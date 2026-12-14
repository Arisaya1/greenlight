// HDR in Steam Game Mode (gamescope) for an SDR window.
//
// Greenlight runs as an X11 (Xwayland) client in Game Mode, and Chromium can't present
// the HDR10 Vulkan swapchain gamescope needs for real HDR content. But when HDR is on in
// Steam's display settings, gamescope drives the panel in HDR10 the whole time and
// composites SDR windows into it: an SDR value v is shown at pow(v, 2.2) * W nits, where
// W is gamescope's "SDR content brightness" (GAMESCOPE_SDR_ON_HDR_CONTENT_BRIGHTNESS on
// an Xwayland root window, a float in nits, 203 by default).
//
// So an SDR window can still reach HDR brightness: raise W to the highlight level we
// want (say 800 nits), and draw normal content darker so it still lands at paper white
// (200 nits = code 0.53 instead of 1.0). Highlights then really go up to W. The shader
// side is OUT_GAMESCOPE in renderer/lib/hdr/hdr.ts; this file is the gamescope side:
// a tiny X11 client that reads whether the output is in HDR and sets / restores W.
//
// gamescope also has GAMESCOPE_HDR_ITM_ENABLE (its own SDR->HDR inverse tone mapping),
// but since gamescope 3.12 the flag never reaches the shader (ValveSoftware/gamescope
// issue 2569), so it does nothing. Don't rely on it.
//
// No Electron imports here, so the tests can load this file directly in Node.

import net from 'node:net'
import fs from 'node:fs'
import nodePath from 'node:path'

export const XA_CARDINAL = 6
export const ATOM_SDR_WHITE = 'GAMESCOPE_SDR_ON_HDR_CONTENT_BRIGHTNESS'
export const ATOM_HDR_OUTPUT = 'GAMESCOPE_HDR_OUTPUT_FEEDBACK' // 1 while gamescope's output is HDR
export const ATOM_SUPPORTS_HDR = 'GAMESCOPE_DISPLAY_SUPPORTS_HDR'
export const GAMESCOPE_DEFAULT_SDR_WHITE = 203 // gamescope's built-in default (rendervulkan.hpp)

// ---- small pure helpers (tested in tests/gamescope) ----

// gamescope stores the float's bits in a 32-bit CARDINAL (bit_cast<float>(uint32)).
export function floatToCard32(f: number): number {
    const b = Buffer.alloc(4)
    b.writeFloatLE(f, 0)
    return b.readUInt32LE(0)
}
export function card32ToFloat(u: number): number {
    const b = Buffer.alloc(4)
    b.writeUInt32LE(u >>> 0, 0)
    return b.readFloatLE(0)
}

// ":1", ":1.0", "unix:1" -> 1. Remote (host:N) displays aren't supported: null.
export function parseDisplayNumber(display: string | undefined): number | null {
    if (!display) return null
    const m = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display.trim())
    return m ? parseInt(m[1], 10) : null
}

// A W value we're willing to keep or restore.
export function validSdrWhite(v: number | null | undefined): v is number {
    return typeof v === 'number' && isFinite(v) && v >= 1 && v <= 10000
}

// gamescope's own command line may set W: --hdr-sdr-content-nits N
export function sdrWhiteFromArgs(args: string[]): number | null {
    for (let i = 0; i < args.length; i++) {
        const a = args[i]
        if (a === '--hdr-sdr-content-nits' && i + 1 < args.length) {
            const v = parseFloat(args[i + 1])
            return validSdrWhite(v) ? v : null
        }
        if (a.startsWith('--hdr-sdr-content-nits=')) {
            const v = parseFloat(a.slice('--hdr-sdr-content-nits='.length))
            return validSdrWhite(v) ? v : null
        }
    }
    return null
}

// Xauthority: find the MIT-MAGIC-COOKIE-1 for a local display. Entries are big-endian:
// family(2) address(2+n) number(2+n) name(2+n) data(2+n).
export function findXauthCookie(file: Buffer, displayNumber: number): Buffer | null {
    let o = 0
    const str = () => {
        if (o + 2 > file.length) throw new Error('short')
        const n = file.readUInt16BE(o); o += 2
        if (o + n > file.length) throw new Error('short')
        const v = file.subarray(o, o + n); o += n
        return v
    }
    let wildcard: Buffer | null = null
    try {
        while (o < file.length) {
            const family = file.readUInt16BE(o); o += 2
            str() // address
            const number = str().toString('latin1')
            const name = str().toString('latin1')
            const data = str()
            if (name !== 'MIT-MAGIC-COOKIE-1') continue
            // 256 = FamilyLocal, 65535 = FamilyWild
            if (family !== 256 && family !== 65535 && family !== 0) continue
            if (number === String(displayNumber)) return Buffer.from(data)
            if (number === '' && !wildcard) wildcard = Buffer.from(data)
        }
    } catch { /* truncated file: use what we found */ }
    return wildcard
}

const pad4 = (n: number) => (4 - (n % 4)) % 4

export function setupRequest(authName: string, authData: Buffer): Buffer {
    const name = Buffer.from(authName, 'latin1')
    const b = Buffer.alloc(12 + name.length + pad4(name.length) + authData.length + pad4(authData.length))
    b.write('l', 0, 'latin1') // little-endian
    b.writeUInt16LE(11, 2)
    b.writeUInt16LE(0, 4)
    b.writeUInt16LE(name.length, 6)
    b.writeUInt16LE(authData.length, 8)
    name.copy(b, 12)
    authData.copy(b, 12 + name.length + pad4(name.length))
    return b
}

export function internAtomRequest(name: string, onlyIfExists: boolean): Buffer {
    const n = Buffer.from(name, 'latin1')
    const b = Buffer.alloc(8 + n.length + pad4(n.length))
    b.writeUInt8(16, 0)
    b.writeUInt8(onlyIfExists ? 1 : 0, 1)
    b.writeUInt16LE(b.length / 4, 2)
    b.writeUInt16LE(n.length, 4)
    n.copy(b, 8)
    return b
}

export function getPropertyRequest(window: number, property: number, type = 0): Buffer {
    const b = Buffer.alloc(24)
    b.writeUInt8(20, 0)
    b.writeUInt8(0, 1) // don't delete
    b.writeUInt16LE(6, 2)
    b.writeUInt32LE(window >>> 0, 4)
    b.writeUInt32LE(property >>> 0, 8)
    b.writeUInt32LE(type >>> 0, 12) // 0 = AnyPropertyType
    b.writeUInt32LE(0, 16) // offset
    b.writeUInt32LE(1, 20) // length in 32-bit units: we only read single values
    return b
}

export function changePropertyCard32Request(window: number, property: number, value: number): Buffer {
    const b = Buffer.alloc(28)
    b.writeUInt8(18, 0)
    b.writeUInt8(0, 1) // PropModeReplace
    b.writeUInt16LE(7, 2)
    b.writeUInt32LE(window >>> 0, 4)
    b.writeUInt32LE(property >>> 0, 8)
    b.writeUInt32LE(XA_CARDINAL, 12)
    b.writeUInt8(32, 16) // format
    b.writeUInt32LE(1, 20) // one item
    b.writeUInt32LE(value >>> 0, 24)
    return b
}

export function deletePropertyRequest(window: number, property: number): Buffer {
    const b = Buffer.alloc(12)
    b.writeUInt8(19, 0)
    b.writeUInt16LE(3, 2)
    b.writeUInt32LE(window >>> 0, 4)
    b.writeUInt32LE(property >>> 0, 8)
    return b
}

export function getInputFocusRequest(): Buffer {
    const b = Buffer.alloc(4)
    b.writeUInt8(43, 0)
    b.writeUInt16LE(1, 2)
    return b
}

// Root window of screen 0 from a successful setup reply (whole reply, header included).
export function rootFromSetupReply(r: Buffer): number {
    const vendorLen = r.readUInt16LE(24)
    const formats = r.readUInt8(29)
    const screen = 40 + vendorLen + pad4(vendorLen) + 8 * formats
    return r.readUInt32LE(screen)
}

// ---- X11 connection: just enough for root window properties ----

type Pending = { resolve: (r: Buffer) => void; reject: (e: Error) => void; seq: number }

export class X11Connection {
    private sock: net.Socket
    private buf = Buffer.alloc(0)
    private seq = 0
    private pending: Pending[] = []
    private atoms = new Map<string, number>()
    private setupDone: ((r: Buffer | Error) => void) | null = null
    private closed = false
    private deferredError: Error | null = null
    root = 0

    private constructor(sock: net.Socket) {
        this.sock = sock
        sock.on('data', d => this.onData(d))
        const fail = (e: Error) => this.fail(e)
        sock.on('error', fail)
        sock.on('close', () => this.fail(new Error('X11 connection closed')))
    }

    // display: an X display string (":1"). Tries the filesystem socket, then the
    // abstract one. Rejects after timeoutMs.
    static async connect(display: string, timeoutMs = 1500, xauthorityPath?: string): Promise<X11Connection> {
        const num = parseDisplayNumber(display)
        if (num === null) throw new Error('unsupported DISPLAY ' + display)
        const paths = [`/tmp/.X11-unix/X${num}`, `\0/tmp/.X11-unix/X${num}`]
        let lastErr: Error = new Error('no X11 socket')
        for (const p of paths) {
            try {
                const sock = await new Promise<net.Socket>((resolve, reject) => {
                    const s = net.createConnection(p)
                    const t = setTimeout(() => { s.destroy(); reject(new Error('timeout')) }, timeoutMs)
                    s.once('connect', () => { clearTimeout(t); resolve(s) })
                    s.once('error', e => { clearTimeout(t); reject(e) })
                })
                const c = new X11Connection(sock)
                await c.setup(num, timeoutMs, xauthorityPath)
                return c
            } catch (e) {
                lastErr = e as Error
            }
        }
        throw lastErr
    }

    private async setup(num: number, timeoutMs: number, xauthorityPath?: string) {
        let cookie: Buffer | null = null
        const xa = xauthorityPath ?? process.env.XAUTHORITY ?? (process.env.HOME ? nodePath.join(process.env.HOME, '.Xauthority') : '')
        if (xa) {
            try { cookie = findXauthCookie(fs.readFileSync(xa), num) } catch { cookie = null }
        }
        const reply = await new Promise<Buffer>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('X11 setup timeout')), timeoutMs)
            this.setupDone = r => { clearTimeout(t); if (r instanceof Error) reject(r); else resolve(r) }
            this.sock.write(cookie ? setupRequest('MIT-MAGIC-COOKIE-1', cookie) : setupRequest('', Buffer.alloc(0)))
        })
        if (reply[0] !== 1) {
            const reasonLen = reply.readUInt8(1)
            throw new Error('X11 connection refused: ' + reply.subarray(8, 8 + reasonLen).toString('latin1'))
        }
        this.root = rootFromSetupReply(reply)
    }

    private fail(e: Error) {
        if (this.closed) return
        this.closed = true
        if (this.setupDone) { const f = this.setupDone; this.setupDone = null; f(e) }
        for (const p of this.pending.splice(0)) p.reject(e)
    }

    private onData(d: Buffer) {
        this.buf = Buffer.concat([this.buf, d])
        if (this.setupDone) {
            if (this.buf.length < 8) return
            const total = 8 + this.buf.readUInt16LE(6) * 4
            if (this.buf.length < total) return
            const r = this.buf.subarray(0, total)
            this.buf = this.buf.subarray(total)
            const f = this.setupDone; this.setupDone = null
            f(Buffer.from(r))
        }
        while (this.buf.length >= 32) {
            const kind = this.buf[0]
            let total = 32
            if (kind === 1) total = 32 + this.buf.readUInt32LE(4) * 4
            if (this.buf.length < total) return
            const msg = Buffer.from(this.buf.subarray(0, total))
            this.buf = this.buf.subarray(total)
            if (kind !== 0 && kind !== 1) continue // event
            const seq = msg.readUInt16LE(2)
            const p = this.pending.length && this.pending[0].seq === seq ? this.pending.shift()! : null
            const err = kind === 0 ? new Error(`X11 error ${msg[1]} for request ${msg[10]}`) : null
            if (!p) {
                // an error for a request without a reply (ChangeProperty): sync() reports it
                if (err) this.deferredError = err
                continue
            }
            if (err) p.reject(err)
            else p.resolve(msg)
        }
    }

    private request(b: Buffer, expectsReply: boolean): Promise<Buffer> {
        if (this.closed) return Promise.reject(new Error('X11 connection closed'))
        this.seq = (this.seq + 1) & 0xffff
        const seq = this.seq
        this.sock.write(b)
        if (!expectsReply) return Promise.resolve(Buffer.alloc(0))
        return new Promise((resolve, reject) => this.pending.push({ resolve, reject, seq }))
    }

    async atom(name: string): Promise<number> {
        const cached = this.atoms.get(name)
        if (cached) return cached
        const r = await this.request(internAtomRequest(name, false), true)
        const a = r.readUInt32LE(8)
        this.atoms.set(name, a)
        return a
    }

    // A single 32-bit property value on the root window, or null when it isn't set.
    async getCard32(name: string): Promise<number | null> {
        const r = await this.request(getPropertyRequest(this.root, await this.atom(name)), true)
        const format = r[1]
        const items = r.readUInt32LE(16)
        if (format !== 32 || items < 1) return null
        return r.readUInt32LE(32)
    }

    async setCard32(name: string, value: number): Promise<void> {
        await this.request(changePropertyCard32Request(this.root, await this.atom(name), value), false)
        await this.sync()
    }

    async delete(name: string): Promise<void> {
        await this.request(deletePropertyRequest(this.root, await this.atom(name)), false)
        await this.sync()
    }

    // Round trip, so errors from earlier requests have arrived.
    async sync(): Promise<void> {
        await this.request(getInputFocusRequest(), true)
        const e = this.deferredError
        this.deferredError = null
        if (e) throw e
    }

    close() {
        this.closed = true
        this.sock.destroy()
    }
}

// ---- the controller the main process uses ----

export interface GamescopeHdrState {
    available: boolean // connected to gamescope's Xwayland
    outputHdr: boolean // gamescope is driving the panel in HDR right now
    supportsHdr: boolean // the panel can do HDR (turn it on in Steam's display settings)
    sdrWhite: number | null // the W we set, null when gamescope's own value is in effect
}

// Find the W that was in effect before we touched it: on another Xwayland root (Steam's
// own display usually), then gamescope's command line, then gamescope's default.
export async function discoverOriginalSdrWhite(ownDisplay: number | null, socketDir = '/tmp/.X11-unix', procDir = '/proc'): Promise<number> {
    let names: string[] = []
    try { names = fs.readdirSync(socketDir) } catch { names = [] }
    const nums = names.map(n => /^X(\d+)$/.exec(n)).filter(Boolean).map(m => parseInt(m![1], 10)).sort((a, b) => a - b)
    // other displays first (Steam sets it on its own root), then our own
    const order = nums.filter(n => n !== ownDisplay).concat(nums.filter(n => n === ownDisplay))
    for (const n of order) {
        let c: X11Connection | null = null
        try {
            c = await X11Connection.connect(':' + n, 800)
            const v = await c.getCard32(ATOM_SDR_WHITE)
            if (v !== null && validSdrWhite(card32ToFloat(v))) return card32ToFloat(v)
        } catch { /* not reachable */ } finally { c?.close() }
    }
    try {
        for (const pid of fs.readdirSync(procDir)) {
            if (!/^\d+$/.test(pid)) continue
            let comm = ''
            try { comm = fs.readFileSync(nodePath.join(procDir, pid, 'comm'), 'utf8').trim() } catch { continue }
            if (!comm.startsWith('gamescope')) continue
            let args: string[] = []
            try { args = fs.readFileSync(nodePath.join(procDir, pid, 'cmdline'), 'latin1').split('\0') } catch { continue }
            const v = sdrWhiteFromArgs(args)
            if (v !== null) return v
        }
    } catch { /* no /proc */ }
    return GAMESCOPE_DEFAULT_SDR_WHITE
}

export class GamescopeHdr {
    private display: string
    private conn: X11Connection | null = null
    private connecting: Promise<X11Connection | null> | null = null
    private original: number | null = null // W before we changed it
    private applied: number | null = null
    private poll: ReturnType<typeof setInterval> | null = null
    private queue: Promise<unknown> = Promise.resolve()
    state: GamescopeHdrState = { available: false, outputHdr: false, supportsHdr: false, sdrWhite: null }

    constructor(display = process.env.DISPLAY || '') {
        this.display = display
    }

    // Poll the output state so the renderer can read it synchronously.
    start(intervalMs = 1500) {
        if (this.poll) return
        this.refresh().catch(() => { /* logged by refresh */ })
        this.poll = setInterval(() => { this.refresh().catch(() => { /* ignore */ }) }, intervalMs)
        if (typeof this.poll === 'object' && this.poll && 'unref' in this.poll) (this.poll as any).unref()
    }

    private async connection(): Promise<X11Connection | null> {
        if (this.conn) return this.conn
        if (!this.connecting) {
            this.connecting = X11Connection.connect(this.display).then(c => {
                this.conn = c
                return c
            }).catch(e => {
                console.warn('[gamescope-hdr] could not connect to X display ' + this.display + ': ' + (e as Error).message)
                return null
            }).finally(() => { this.connecting = null })
        }
        return this.connecting
    }

    private serial<T>(f: () => Promise<T>): Promise<T> {
        const p = this.queue.then(f, f)
        this.queue = p.catch(() => undefined)
        return p
    }

    async refresh(): Promise<GamescopeHdrState> {
        return this.serial(async () => {
            const c = await this.connection()
            if (!c) {
                this.state = { ...this.state, available: false, outputHdr: false }
                return this.state
            }
            try {
                const out = await c.getCard32(ATOM_HDR_OUTPUT)
                const sup = await c.getCard32(ATOM_SUPPORTS_HDR)
                this.state = { available: true, outputHdr: out === 1, supportsHdr: sup === 1, sdrWhite: this.applied }
            } catch (e) {
                this.conn?.close()
                this.conn = null
                this.state = { ...this.state, available: false, outputHdr: false }
            }
            return this.state
        })
    }

    // nits: the SDR white to ask gamescope for, or null to put back what was there.
    async setSdrWhite(nits: number | null): Promise<boolean> {
        return this.serial(async () => {
            if (nits !== null && !validSdrWhite(nits)) return false
            if (nits === this.applied) return true
            const c = await this.connection()
            if (!c) return false
            try {
                if (nits === null) {
                    if (this.applied === null) return true
                    const back = this.original ?? GAMESCOPE_DEFAULT_SDR_WHITE
                    await c.setCard32(ATOM_SDR_WHITE, floatToCard32(back))
                    console.log('[gamescope-hdr] SDR content brightness restored to ' + back + ' nits')
                    this.applied = null
                } else {
                    if (this.applied === null) {
                        this.original = await discoverOriginalSdrWhite(parseDisplayNumber(this.display))
                    }
                    await c.setCard32(ATOM_SDR_WHITE, floatToCard32(nits))
                    if (this.applied === null) console.log('[gamescope-hdr] SDR content brightness ' + this.original + ' -> ' + nits + ' nits')
                    this.applied = nits
                }
                this.state = { ...this.state, sdrWhite: this.applied }
                return true
            } catch (e) {
                console.warn('[gamescope-hdr] could not set SDR content brightness: ' + (e as Error).message)
                return false
            }
        })
    }

    async dispose() {
        if (this.poll) clearInterval(this.poll)
        this.poll = null
        await this.setSdrWhite(null).catch(() => false)
        this.conn?.close()
        this.conn = null
    }
}
