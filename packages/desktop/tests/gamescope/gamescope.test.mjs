// Tests for Steam Game Mode HDR: the X11 side (main/gamescope.ts) and the colour maths
// the shader uses (renderer/lib/hdr/hdr.ts). Run: yarn desktop test:gamescope
// The X11 tests start a throwaway Xvfb and skip when it isn't installed.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
    floatToCard32, card32ToFloat, parseDisplayNumber, sdrWhiteFromArgs, findXauthCookie, validSdrWhite,
    setupRequest, internAtomRequest, getPropertyRequest, changePropertyCard32Request, rootFromSetupReply,
    X11Connection, GamescopeHdr, discoverOriginalSdrWhite, ATOM_SDR_WHITE, ATOM_HDR_OUTPUT, ATOM_SUPPORTS_HDR,
} from '../../main/gamescope.ts'
import {
    DEFAULT_HDR, OUT_GAMESCOPE, OUT_PSEUDO, OUT_SCRGB, resolveOutput, gamescopeSdrWhite, gamescopeEncode, gamescopeDecode,
    gamescopeRollOff, clampHdr, peakForDisplay,
} from '../../renderer/lib/hdr/hdr.ts'

// ---- X11 wire format ----

test('float <-> CARDINAL bits match bit_cast<float>', () => {
    assert.equal(floatToCard32(203), 0x434b0000)
    assert.equal(floatToCard32(1000), 0x447a0000)
    assert.equal(card32ToFloat(0x434b0000), 203)
    for (const v of [80, 203.5, 400, 812.25, 10000]) assert.equal(card32ToFloat(floatToCard32(v)), Math.fround(v))
})

test('DISPLAY parsing', () => {
    assert.equal(parseDisplayNumber(':0'), 0)
    assert.equal(parseDisplayNumber(':1.0'), 1)
    assert.equal(parseDisplayNumber('unix:12'), 12)
    assert.equal(parseDisplayNumber('host:0'), null)
    assert.equal(parseDisplayNumber(''), null)
    assert.equal(parseDisplayNumber(undefined), null)
})

test('gamescope --hdr-sdr-content-nits from a command line', () => {
    assert.equal(sdrWhiteFromArgs(['gamescope', '-e', '--hdr-enabled', '--hdr-sdr-content-nits', '300', '--', 'steam']), 300)
    assert.equal(sdrWhiteFromArgs(['gamescope', '--hdr-sdr-content-nits=450']), 450)
    assert.equal(sdrWhiteFromArgs(['gamescope', '--hdr-enabled']), null)
    assert.equal(sdrWhiteFromArgs(['gamescope', '--hdr-sdr-content-nits', 'abc']), null)
    assert.equal(validSdrWhite(0), false)
    assert.equal(validSdrWhite(203), true)
})

test('Xauthority cookie lookup', () => {
    const entry = (family, addr, num, name, data) => {
        const parts = [addr, num, name].map(s => Buffer.from(s, 'latin1')).concat([data])
        const head = Buffer.alloc(2); head.writeUInt16BE(family)
        return Buffer.concat([head, ...parts.flatMap(p => { const l = Buffer.alloc(2); l.writeUInt16BE(p.length); return [l, p] })])
    }
    const c0 = Buffer.alloc(16, 0xaa), c1 = Buffer.alloc(16, 0xbb)
    const file = Buffer.concat([entry(256, 'deck', '0', 'MIT-MAGIC-COOKIE-1', c0), entry(256, 'deck', '1', 'MIT-MAGIC-COOKIE-1', c1)])
    assert.deepEqual(findXauthCookie(file, 1), c1)
    assert.deepEqual(findXauthCookie(file, 0), c0)
    assert.equal(findXauthCookie(file, 5), null)
    assert.equal(findXauthCookie(file.subarray(0, 7), 0), null) // truncated: no crash
})

test('request encoding: lengths are in 4-byte units and padded', () => {
    const s = setupRequest('MIT-MAGIC-COOKIE-1', Buffer.alloc(16))
    assert.equal(s.length, 12 + 20 + 16) // name 18 -> padded 20
    assert.equal(s.toString('latin1', 0, 1), 'l')
    const ia = internAtomRequest(ATOM_SDR_WHITE, false)
    assert.equal(ia.length % 4, 0)
    assert.equal(ia.readUInt16LE(2) * 4, ia.length)
    assert.equal(getPropertyRequest(1, 2).readUInt16LE(2) * 4, 24)
    const cp = changePropertyCard32Request(0x123, 0x456, floatToCard32(800))
    assert.equal(cp.readUInt16LE(2) * 4, cp.length)
    assert.equal(cp.readUInt32LE(24), floatToCard32(800))
    // setup reply: vendor "ab" (padded to 4), one format, root 0xdead
    const r = Buffer.alloc(40 + 4 + 8 + 4)
    r[0] = 1; r.writeUInt16LE(2, 24); r[29] = 1; r.writeUInt32LE(0xdead, 52)
    assert.equal(rootFromSetupReply(r), 0xdead)
})

// ---- against a real X server ----

const haveXvfb = spawnSync('sh', ['-c', 'command -v Xvfb']).status === 0

async function withXvfb(fn) {
    const num = 90 + Math.floor(Math.random() * 400)
    const xvfb = spawn('Xvfb', [':' + num, '-nolisten', 'tcp', '-screen', '0', '320x240x24'], { stdio: 'ignore' })
    try {
        for (let i = 0; i < 100 && !fs.existsSync(`/tmp/.X11-unix/X${num}`); i++) await new Promise(r => setTimeout(r, 50))
        await new Promise(r => setTimeout(r, 150))
        return await fn(num)
    } finally {
        xvfb.kill()
    }
}

test('X11 client: set, read back from a second connection, delete', { skip: !haveXvfb && 'Xvfb not installed' }, async () => {
    await withXvfb(async num => {
        const a = await X11Connection.connect(':' + num, 2000, '/nonexistent')
        const b = await X11Connection.connect(':' + num, 2000, '/nonexistent')
        try {
            assert.ok(a.root > 0)
            assert.equal(await a.getCard32(ATOM_SDR_WHITE), null)
            await a.setCard32(ATOM_SDR_WHITE, floatToCard32(812.5))
            assert.equal(card32ToFloat(await b.getCard32(ATOM_SDR_WHITE)), 812.5)
            assert.equal(await a.atom(ATOM_SDR_WHITE), await b.atom(ATOM_SDR_WHITE))
            await a.delete(ATOM_SDR_WHITE)
            assert.equal(await b.getCard32(ATOM_SDR_WHITE), null)
        } finally { a.close(); b.close() }
    })
})

test('GamescopeHdr: reads output state, sets W, restores the original', { skip: !haveXvfb && 'Xvfb not installed' }, async () => {
    await withXvfb(async num => {
        // pretend to be gamescope: HDR output on, Steam's W of 340 nits on this root
        const gs = await X11Connection.connect(':' + num, 2000, '/nonexistent')
        await gs.setCard32(ATOM_HDR_OUTPUT, 1)
        await gs.setCard32(ATOM_SUPPORTS_HDR, 1)
        await gs.setCard32(ATOM_SDR_WHITE, floatToCard32(340))
        const ctl = new GamescopeHdr(':' + num)
        try {
            const st = await ctl.refresh()
            assert.deepEqual(st, { available: true, outputHdr: true, supportsHdr: true, sdrWhite: null })
            assert.equal(await ctl.setSdrWhite(800), true)
            assert.equal(card32ToFloat(await gs.getCard32(ATOM_SDR_WHITE)), 800)
            assert.equal(await ctl.setSdrWhite(650), true) // a change while streaming keeps the first original
            assert.equal(card32ToFloat(await gs.getCard32(ATOM_SDR_WHITE)), 650)
            assert.equal(await ctl.setSdrWhite(-5), false) // rejected, nothing changes
            assert.equal(card32ToFloat(await gs.getCard32(ATOM_SDR_WHITE)), 650)
            assert.equal(await ctl.setSdrWhite(null), true)
            assert.equal(card32ToFloat(await gs.getCard32(ATOM_SDR_WHITE)), 340)
            await gs.setCard32(ATOM_HDR_OUTPUT, 0)
            assert.equal((await ctl.refresh()).outputHdr, false)
        } finally { await ctl.dispose(); gs.close() }
    })
})

test('original W falls back to gamescope\'s command line, then 203', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-'))
    const sock = path.join(tmp, 'sockets'); fs.mkdirSync(sock)
    const proc = path.join(tmp, 'proc'); fs.mkdirSync(path.join(proc, '4242'), { recursive: true })
    fs.writeFileSync(path.join(proc, '4242', 'comm'), 'gamescope-wl\n')
    fs.writeFileSync(path.join(proc, '4242', 'cmdline'), ['gamescope', '--hdr-enabled', '--hdr-sdr-content-nits', '275', '--', 'steam'].join('\0'))
    assert.equal(await discoverOriginalSdrWhite(1, sock, proc), 275)
    fs.writeFileSync(path.join(proc, '4242', 'cmdline'), ['gamescope', '--hdr-enabled'].join('\0'))
    assert.equal(await discoverOriginalSdrWhite(1, sock, proc), 203)
    fs.rmSync(tmp, { recursive: true, force: true })
})

// ---- colour maths ----

test('Game Mode HDR is chosen only when gamescope\'s output is HDR', () => {
    const block = 'Steam Game Mode'
    const auto = { ...DEFAULT_HDR, mode: 'auto' }
    assert.equal(resolveOutput(auto, false, false, block, true).out, OUT_GAMESCOPE)
    assert.equal(resolveOutput({ ...auto, mode: 'native' }, false, false, block, true).out, OUT_GAMESCOPE)
    assert.equal(resolveOutput(auto, false, false, block, false).out, OUT_PSEUDO) // HDR off in Steam
    assert.equal(resolveOutput({ ...auto, mode: 'pseudo' }, false, false, block, true).out, OUT_PSEUDO)
    assert.equal(resolveOutput({ ...auto, mode: 'off' }, false, false, block, true).out, 0)
})

test('W asked of gamescope: the brightest highlight, capped by Display peak, never below paper white', () => {
    const s = clampHdr({ ...DEFAULT_HDR, paperWhite: 200, peak: 4, displayPeak: 1000 })
    assert.equal(gamescopeSdrWhite(s), 800)
    assert.equal(gamescopeSdrWhite({ ...s, peak: 10 }), 1000)
    assert.equal(gamescopeSdrWhite({ ...s, peak: 1 }), 200)
    assert.equal(gamescopeSdrWhite({ ...s, displayPeak: 150 }), 200)
    // "Use full display peak" makes the brightest highlight equal W
    const full = { ...s, peak: peakForDisplay(s) }
    assert.equal(gamescopeSdrWhite(full), 1000)
})

test('encode is the exact inverse of gamescope\'s SDR->HDR mapping (pow 2.2 x W)', () => {
    const W = 800
    for (const nits of [0, 0.5, 5, 50, 100, 203, 400, 799, 800]) {
        const code = gamescopeEncode(nits, W)
        assert.ok(code >= 0 && code <= 1)
        assert.ok(Math.abs(gamescopeDecode(code, W) - nits) < 1e-9 * Math.max(1, nits), `${nits} nits`)
    }
    assert.equal(gamescopeEncode(5000, W), 1) // above W clips to white
    assert.equal(gamescopeEncode(-3, W), 0)
    // paper white at 200 of 800 nits sits at code ~0.533 (136/255), leaving 4x headroom
    assert.ok(Math.abs(gamescopeEncode(200, 800) * 255 - 136.0) < 0.5)
})

test('8-bit precision: how many steps normal content keeps', () => {
    const codes = (paper, W) => {
        const steps = new Set()
        for (let i = 0; i <= 2000; i++) steps.add(Math.round(gamescopeEncode((i / 2000) ** 2.2 * paper, W) * 255))
        return steps.size
    }
    // all 256 codes with no headroom, ~137 at the default 4x (203 -> 812 nits),
    // ~125 at 5x (203 -> 1000 nits): about one bit less, which the shader's dither hides
    assert.equal(codes(203, 203), 256)
    assert.equal(codes(203, 812), 137)
    assert.equal(codes(203, 1000), 125)
})

test('roll-off: identity below 75% of W, brightest highlight lands exactly on W, monotonic', () => {
    const paper = 200, peak = 6, W = 1000 // expansion reaches 1200 nits, must fit into 1000
    assert.equal(gamescopeRollOff(500, paper, peak, W), 500)
    assert.equal(gamescopeRollOff(750, paper, peak, W), 750)
    assert.ok(Math.abs(gamescopeRollOff(paper * peak, paper, peak, W) - W) < 1e-9)
    let prev = -1
    for (let n = 0; n <= paper * peak; n += 5) {
        const r = gamescopeRollOff(n, paper, peak, W)
        assert.ok(r >= prev && r <= W + 1e-9); prev = r
    }
    // nothing to fit: untouched
    assert.equal(gamescopeRollOff(900, 200, 4, 1000), 900)
})
