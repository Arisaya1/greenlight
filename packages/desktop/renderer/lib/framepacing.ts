// Frame pacing diagnostics for the stream <video>.
//
// A stream frame passes through four stages before it is on screen, and each
// one can make frame times uneven:
//   1. network   - packets for a frame arrive late or in bursts (Wi-Fi, ISP)
//   2. decode    - the decoder can't keep up and drops frames
//   3. render    - the page's main thread or the upscaler holds up a frame
//   4. display   - the monitor refresh is not a multiple of the stream fps, so
//                  frames alternate between N and N+1 refreshes (judder)
// This module measures each stage separately so the overlay can say which one
// is at fault instead of showing a single "fps" number.

export interface FrameSample {
    presentMs: number // time between this frame and the previous one reaching the screen
    receiveMs: number | null // time between this frame and the previous one arriving from the network
    skipped: number // frames the compositor never showed between this callback and the last
    at: number // when this frame was expected on screen (performance.now() clock)
}

// Why one long gap between frames happened. A gap counts as a spike when it is
// longer than 2x the frame budget (e.g. > 33 ms at 60 fps).
export interface SpikeCauses {
    network: number // the frame itself arrived late from the network
    mainThread: number // it arrived on time, but the page's main thread was blocked
    decodeRender: number // it arrived on time and nothing blocked the page: decoder or compositor was late
}

export interface PacingReport {
    frames: number
    streamFps: number // fps the stream delivers (decoder side, from getStats)
    presentFps: number // frames that actually reached the screen per second
    refreshHz: number // monitor refresh estimated from requestAnimationFrame
    presentAvg: number
    presentStd: number // ms. 0 = perfectly even frames
    presentP99: number
    presentMax: number // longest gap between two frames in the window
    spikes: number // gaps > 2x the frame budget in the window
    spikeCauses: SpikeCauses
    decoder: string | null // decoderImplementation from WebRTC stats
    hardwareDecode: boolean | null // powerEfficientDecoder: false = software (CPU) decoding
    receiveStd: number | null // same, but for network arrival
    skipped: number // frames decoded but never shown (last window)
    decodeDropped: number // frames dropped by the decoder (last window)
    freezes: number // video freezes reported by WebRTC (last window)
    jitterBufferMs: number | null // average time a frame waits in the jitter buffer
    longTaskMs: number // main thread time lost to tasks > 50 ms (last window)
    upscalerGpuMs: number | null
    causes: string[] // most likely causes, worst first
}

const WINDOW = 240 // frames kept for the graph and the stats (~4 s at 60 fps)

function mean(a: number[]) {
    return a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0
}
function std(a: number[]) {
    if (a.length < 2) return 0
    const m = mean(a)
    return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1))
}
function percentile(a: number[], p: number) {
    if (!a.length) return 0
    const s = [...a].sort((x, y) => x - y)
    return s[Math.min(s.length - 1, Math.floor(p * s.length))]
}
function median(a: number[]) {
    return percentile(a, 0.5)
}

// Upscaler publishes its GPU cost here so the pacing report can blame it.
export const upscalerProbe: { gpuMs: number | null; active: boolean } = { gpuMs: null, active: false }

export class FrameTimeMonitor {
    samples: FrameSample[] = []
    private video: HTMLVideoElement
    private pc: () => RTCPeerConnection | undefined
    private rvfc = 0
    private raf = 0
    private statsTimer: any
    private longTaskObs: PerformanceObserver | null = null
    private destroyed = false

    private lastDisplay = 0
    private lastReceive = 0
    private lastPresented = 0
    private rafTimes: number[] = []
    private rafLast = 0
    private longTasks: { t: number; d: number }[] = []

    private prevStats: { t: number; decoded: number; dropped: number; freezes: number; jbDelay: number; jbCount: number } | null = null
    private stats = { streamFps: 0, decodeDropped: 0, freezes: 0, jitterBufferMs: null as number | null, decoder: null as string | null, hardwareDecode: null as boolean | null }

    constructor(video: HTMLVideoElement, pc: () => RTCPeerConnection | undefined) {
        this.video = video
        this.pc = pc

        const onFrame = (now: number, meta: any) => {
            if (this.destroyed) return
            this.rvfc = video.requestVideoFrameCallback(onFrame)
            const display = meta.expectedDisplayTime || now
            const receive = meta.receiveTime || 0
            const presented = meta.presentedFrames || 0
            if (this.lastDisplay) {
                this.samples.push({
                    presentMs: display - this.lastDisplay,
                    receiveMs: receive && this.lastReceive ? receive - this.lastReceive : null,
                    skipped: Math.max(0, presented - this.lastPresented - 1),
                    at: display,
                })
                if (this.samples.length > WINDOW) this.samples.shift()
            }
            this.lastDisplay = display
            this.lastReceive = receive
            this.lastPresented = presented
        }
        this.rvfc = video.requestVideoFrameCallback(onFrame)

        const onRaf = (t: number) => {
            if (this.destroyed) return
            if (this.rafLast) {
                this.rafTimes.push(t - this.rafLast)
                if (this.rafTimes.length > 120) this.rafTimes.shift()
            }
            this.rafLast = t
            this.raf = requestAnimationFrame(onRaf)
        }
        this.raf = requestAnimationFrame(onRaf)

        try {
            this.longTaskObs = new PerformanceObserver((list) => {
                for (const e of list.getEntries()) this.longTasks.push({ t: e.startTime, d: e.duration })
            })
            this.longTaskObs.observe({ type: 'longtask', buffered: false })
        } catch {
            this.longTaskObs = null
        }

        this.statsTimer = setInterval(() => this.pollStats(), 1000)
    }

    destroy() {
        this.destroyed = true
        this.video.cancelVideoFrameCallback(this.rvfc)
        cancelAnimationFrame(this.raf)
        clearInterval(this.statsTimer)
        this.longTaskObs?.disconnect()
    }

    private async pollStats() {
        const pc = this.pc()
        if (!pc) return
        try {
            const stats = await pc.getStats()
            stats.forEach((r: any) => {
                if (r.type !== 'inbound-rtp' || r.kind !== 'video') return
                const cur = {
                    t: performance.now(),
                    decoded: r.framesDecoded || 0,
                    dropped: r.framesDropped || 0,
                    freezes: r.freezeCount || 0,
                    jbDelay: r.jitterBufferDelay || 0,
                    jbCount: r.jitterBufferEmittedCount || 0,
                }
                this.stats.decoder = r.decoderImplementation || null
                this.stats.hardwareDecode = typeof r.powerEfficientDecoder === 'boolean' ? r.powerEfficientDecoder : null
                const p = this.prevStats
                if (p) {
                    const dt = (cur.t - p.t) / 1000
                    this.stats.streamFps = dt > 0 ? (cur.decoded - p.decoded) / dt : 0
                    this.stats.decodeDropped = cur.dropped - p.dropped
                    this.stats.freezes = cur.freezes - p.freezes
                    const n = cur.jbCount - p.jbCount
                    this.stats.jitterBufferMs = n > 0 ? (cur.jbDelay - p.jbDelay) / n * 1000 : null
                }
                this.prevStats = cur
            })
        } catch {
            // connection closing
        }
    }

    report(): PacingReport {
        const s = this.samples
        const present = s.map(x => x.presentMs)
        const receive = s.map(x => x.receiveMs).filter((x): x is number => x !== null)
        const now = performance.now()
        this.longTasks = this.longTasks.filter(x => now - x.t < 4000)
        const presentAvg = mean(present)
        const refreshMs = median(this.rafTimes)
        const budget = this.stats.streamFps > 0 ? 1000 / this.stats.streamFps : 1000 / 60
        const spikeCauses: SpikeCauses = { network: 0, mainThread: 0, decodeRender: 0 }
        let spikes = 0
        for (const f of s) {
            if (f.presentMs <= budget * 2) continue
            spikes++
            const start = f.at - f.presentMs
            if (f.receiveMs !== null && f.receiveMs > budget * 1.6) spikeCauses.network++
            else if (this.longTasks.some(x => x.t < f.at && x.t + x.d > start)) spikeCauses.mainThread++
            else spikeCauses.decodeRender++
        }
        const r: PacingReport = {
            frames: s.length,
            streamFps: Math.round(this.stats.streamFps * 10) / 10,
            presentFps: presentAvg > 0 ? Math.round(10000 / presentAvg) / 10 : 0,
            refreshHz: refreshMs > 0 ? Math.round(1000 / refreshMs) : 0,
            presentAvg,
            presentStd: std(present),
            presentP99: percentile(present, 0.99),
            presentMax: present.length ? Math.max(...present) : 0,
            spikes,
            spikeCauses,
            decoder: this.stats.decoder,
            hardwareDecode: this.stats.hardwareDecode,
            receiveStd: receive.length > 10 ? std(receive) : null,
            skipped: s.reduce((a, x) => a + x.skipped, 0),
            decodeDropped: this.stats.decodeDropped,
            freezes: this.stats.freezes,
            jitterBufferMs: this.stats.jitterBufferMs,
            longTaskMs: Math.round(this.longTasks.reduce((a, x) => a + x.d, 0)),
            upscalerGpuMs: upscalerProbe.active ? upscalerProbe.gpuMs : null,
            causes: [],
        }
        r.causes = diagnose(r)
        return r
    }
}

// Turns the numbers into plain explanations, most likely cause first.
export function diagnose(r: PacingReport): string[] {
    const out: { score: number; text: string }[] = []
    if (r.frames < 30) return ['Collecting frames…']
    const fps = r.streamFps || r.presentFps
    const budget = fps > 0 ? 1000 / fps : 16.7

    // display cadence: 60 fps on a 144 Hz screen shows frames for 2,3,2,3... refreshes
    if (r.refreshHz > 0 && fps > 0) {
        const ratio = r.refreshHz / fps
        const off = Math.abs(ratio - Math.round(ratio))
        if (ratio >= 1 && off > 0.08) {
            const lo = Math.floor(ratio), hi = Math.ceil(ratio)
            out.push({
                score: 3 + off * 10,
                text: `Display cadence: ${r.refreshHz} Hz is not a multiple of ${Math.round(fps)} fps, so frames stay on screen for ${lo} or ${hi} refreshes ` +
                    `(${(lo * 1000 / r.refreshHz).toFixed(1)} / ${(hi * 1000 / r.refreshHz).toFixed(1)} ms). ` +
                    'VSync can\'t fix this. Use a G-Sync/FreeSync display in fullscreen with VSync off, or set the monitor to a multiple of the stream fps.',
            })
        } else if (ratio < 0.97) {
            out.push({ score: 4, text: `Display refresh (${r.refreshHz} Hz) is lower than the stream (${Math.round(fps)} fps), so frames get skipped every second.` })
        }
    }

    // long gaps (stalls), split by where the frame was held up
    if (r.spikes > 0) {
        const c = r.spikeCauses
        const parts = [
            c.network && `${c.network} arrived late from the network`,
            c.mainThread && `${c.mainThread} while the app's main thread was blocked`,
            c.decodeRender && `${c.decodeRender} arrived on time but were decoded/shown late`,
        ].filter(Boolean).join(', ')
        out.push({
            score: 6 + r.spikes,
            text: `${r.spikes} stalls over ${(budget * 2).toFixed(0)} ms (worst ${r.presentMax.toFixed(0)} ms): ${parts}.`,
        })
    }
    if (r.hardwareDecode === false) {
        out.push({
            score: 7 + r.spikeCauses.decodeRender,
            text: `Software video decoding (${r.decoder || 'unknown decoder'}). The CPU decoder falls behind on big frames and causes stalls. ` +
                'On Linux turn on "Hardware video decoding (VA-API)" in Settings › Video and restart.',
        })
    }

    // network: frames already arrive unevenly
    if (r.receiveStd !== null && r.receiveStd > 3) {
        out.push({
            score: r.receiveStd / 2,
            text: `Network: frames arrive unevenly (±${r.receiveStd.toFixed(1)} ms). ` +
                `Raise "Smoothing buffer" in Settings › Video${r.jitterBufferMs !== null ? ` (now ~${r.jitterBufferMs.toFixed(0)} ms)` : ''}, or use a wired connection.`,
        })
    }

    if (r.upscalerGpuMs !== null && r.upscalerGpuMs > budget * 0.85) {
        out.push({
            score: 5 + r.upscalerGpuMs / budget,
            text: `Upscaler: ${r.upscalerGpuMs.toFixed(1)} ms GPU per frame vs a ${budget.toFixed(1)} ms budget. Pick a lighter shader or turn it off.`,
        })
    }

    if (r.decodeDropped > 0) {
        out.push({ score: 4 + r.decodeDropped, text: `Decoder dropped ${r.decodeDropped} frames in the last second. Lower the bitrate or check hardware decoding is on.` })
    }
    if (r.freezes > 0) {
        out.push({ score: 6, text: `Video froze ${r.freezes}× in the last second (packet loss or a missing keyframe).` })
    }
    if (r.longTaskMs > 100) {
        out.push({ score: 2 + r.longTaskMs / 200, text: `App busy: the page's main thread was blocked for ${r.longTaskMs} ms in the last 4 s (close the debug panel if it's open).` })
    }
    if (r.skipped > 2 && !out.length) {
        out.push({ score: 2, text: `${r.skipped} decoded frames were never shown. The compositor is missing frames: try VSync on, or fullscreen.` })
    }

    if (!out.length) {
        return r.presentStd < 2 ? ['Frame pacing looks even.'] : [`Uneven by ±${r.presentStd.toFixed(1)} ms with no single clear cause.`]
    }
    return out.sort((a, b) => b.score - a.score).map(x => x.text)
}

// Hold frames in the WebRTC jitter buffer for a little longer so they come out
// at an even rate. Costs exactly that much added latency. 0 = browser default
// (render each frame as soon as it can be decoded).
const appliedTo = new WeakMap<RTCRtpReceiver, number>()
export function applyJitterBuffer(pc: RTCPeerConnection | undefined, ms: number) {
    if (!pc) return false
    let applied = false
    for (const r of pc.getReceivers()) {
        if (!r.track || (r.track.kind !== 'video' && r.track.kind !== 'audio')) continue
        if (appliedTo.get(r) === ms) continue // setting it again nudges the buffer, so only on change
        appliedTo.set(r, ms)
        // audio gets the same target so lip sync holds
        if ('jitterBufferTarget' in r) {
            (r as any).jitterBufferTarget = ms > 0 ? ms : null
            applied = true
        } else if ('playoutDelayHint' in r) {
            (r as any).playoutDelayHint = ms > 0 ? ms / 1000 : null
            applied = true
        }
    }
    return applied
}
