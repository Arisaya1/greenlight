// Frame pacer for the stream video.
//
// Why: xCloud asks for zero playout delay, so Chromium shows each frame the
// moment it is decoded and ignores RTCRtpReceiver.jitterBufferTarget. Network
// jitter then reaches the screen as is: frames arrive 7-27 ms apart instead of
// 16.7, and when two arrive close together the newer replaces the older before
// it is shown (a skipped frame).
//
// How: read the decoded frames ourselves (MediaStreamTrackProcessor on a clone
// of the track) and show each one at its RTP timestamp + a small delay, so they
// come out exactly as far apart as the console rendered them. The delay adapts
// to how late frames actually arrive, so it costs only as much latency as the
// network jitter needs. VideoFrame.timestamp is useless here (Chromium sets it
// from the arrival time). metadata().rtpTimestamp carries the source clock.
import { FrameSample, pacerProbe } from './framepacing'

// 'instant' is the opposite trade: lowest latency, no evening out. Each frame is drawn
// the moment it is decoded into a desynchronized (low-latency) canvas, which skips the
// wait for the next requestAnimationFrame and, where the platform supports it
// (Windows, ChromeOS), the compositor. Frame times then follow the network, and a
// frame can tear. See docs/features/low-latency.md.
export type PacingMode = 'off' | 'auto' | 'smooth' | 'instant'

interface Queued { frame: VideoFrame; rtpMs: number; arrival: number }

export interface PacerStats {
    delayMs: number // frames are shown this long after the earliest a frame has arrived
    addedMs: number // latency added vs. no pacing: delayMs minus the median lateness
    lateP95: number // how late frames arrive vs. the source clock, 95th percentile
    dropped: number // frames closed without being shown (total)
    shifts: number // late frames absorbed by shifting the schedule (total)
    resyncs: number // hiccups where the pacer jumped ahead (total)
    shown: number
}

// Lets the upscaler take over drawing while the pacer decides *when* to draw.
export const pacerBridge: {
    pacer: FramePacer | null
    // returns true if it drew the frame itself (shader on)
    upscaler: { renderFrame(f: VideoFrame): boolean } | null
} = { pacer: null, upscaler: null }

const RTP_HZ = 90 // video RTP clock is 90 kHz = 90 ticks per ms
const LATE_WINDOW_MS = 3000
const MAX_QUEUE = 8
// pct/maxMs: the base delay covers this share of late frames, up to maxMs.
// A frame later than that shifts the whole schedule by its lateness, so the frames
// after it stay evenly spaced (one held frame, no fast-forward). The schedule then
// plays ~2.5% fast until it is back on the base delay, which is not visible.
// resyncMs: a frame later than this is a hiccup, not jitter: jump to it and drop the
// backlog instead of carrying that much latency forward.
const MODES = {
    auto: { pct: 0.90, maxMs: 40, resyncMs: 100 },
    smooth: { pct: 0.99, maxMs: 100, resyncMs: 150 },
}
const CATCHUP_MS_PER_FRAME = 0.4

function percentile(a: number[], p: number) {
    if (!a.length) return 0
    const s = [...a].sort((x, y) => x - y)
    return s[Math.min(s.length - 1, Math.floor(p * s.length))]
}

export class FramePacer {
    readonly mode: PacingMode
    samples: FrameSample[] = [] // same shape the frame-time overlay reads from rVFC
    stats: PacerStats = { delayMs: 0, addedMs: 0, lateP95: 0, dropped: 0, shifts: 0, resyncs: 0, shown: 0 }

    private video: HTMLVideoElement
    private track: MediaStreamTrack
    private reader: ReadableStreamDefaultReader<VideoFrame> | null = null
    private canvas: HTMLCanvasElement
    private ctx: CanvasRenderingContext2D
    private queue: Queued[] = []
    private current: VideoFrame | null = null
    private raf = 0
    private destroyed = false
    private prevOpacity: string

    // RTP unwrap
    private lastRtp = -1
    private rtpBase = 0
    // clock mapping: arrival = rtpMs + offset; base is the earliest (least delayed) offset seen
    private base: number | null = null
    private offsets: { t: number; o: number }[] = []
    private delay = 0
    private target = 0 // base delay for the mode; delay sits above it after late frames
    private resyncMs = 100
    private frameMs = 1000 / 60 // source frame interval, from the RTP clock
    private lastRtpMs: number | null = null
    private lastShownAt = 0
    private lastShownArrival = 0
    private vsync = 1000 / 60
    private rafLast = 0
    private rafDeltas: number[] = []

    constructor(video: HTMLVideoElement, track: MediaStreamTrack, mode: PacingMode) {
        this.video = video
        this.mode = mode
        // a clone, so the <video> keeps its own sink (input focus, fallback, upscaler sizing)
        this.track = track.clone()

        const canvas = document.createElement('canvas')
        canvas.id = 'component_streamcomponent_pacer'
        Object.assign(canvas.style, {
            position: 'absolute', left: '0', top: '0', width: '100%', height: '100%',
            pointerEvents: 'none', zIndex: '95', background: '#000',
        })
        video.parentElement.style.position = video.parentElement.style.position || 'fixed'
        video.parentElement.appendChild(canvas)
        this.canvas = canvas
        this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: mode === 'instant' })
        // keep the video playing and laid out, just not visible
        this.prevOpacity = video.style.opacity
        video.style.opacity = '0'

        pacerBridge.pacer = this
        pacerProbe.samples = this.samples
        if (process.env.NODE_ENV !== 'production') (window as any).__glPacer = this // for dbg/ probes
        this.readLoop()
        this.raf = requestAnimationFrame(this.tick)
    }

    static supported() {
        return typeof (window as any).MediaStreamTrackProcessor !== 'undefined'
    }

    destroy() {
        if (this.destroyed) return
        this.destroyed = true
        cancelAnimationFrame(this.raf)
        this.reader?.cancel().catch(() => {})
        this.track.stop()
        this.queue.forEach(q => q.frame.close())
        this.queue = []
        this.current?.close()
        this.current = null
        this.canvas.remove()
        this.video.style.opacity = this.prevOpacity
        if (pacerBridge.pacer === this) pacerBridge.pacer = null
        if (pacerProbe.samples === this.samples) pacerProbe.samples = null
    }

    private async readLoop() {
        const Processor = (window as any).MediaStreamTrackProcessor
        const proc = new Processor({ track: this.track, maxBufferSize: MAX_QUEUE })
        this.reader = proc.readable.getReader()
        while (!this.destroyed) {
            let res: ReadableStreamReadResult<VideoFrame>
            try {
                res = await this.reader.read()
            } catch {
                break
            }
            if (res.done || !res.value) break
            if (this.destroyed) { res.value.close(); break }
            if (this.mode === 'instant') {
                const now = performance.now()
                this.show({ frame: res.value, rtpMs: NaN, arrival: now }, now, 0)
                continue
            }
            this.onFrame(res.value, performance.now())
        }
    }

    private onFrame(frame: VideoFrame, arrival: number) {
        const md: any = (frame as any).metadata ? (frame as any).metadata() : {}
        const rtp: number | undefined = md.rtpTimestamp
        if (rtp === undefined) {
            // no source clock: show on arrival (same as no pacing)
            this.queue.push({ frame, rtpMs: NaN, arrival })
            return
        }
        // unwrap the 32-bit RTP clock
        if (this.lastRtp >= 0) {
            const d = rtp - this.lastRtp
            if (d < -0x80000000) this.rtpBase += 0x100000000
            else if (d > 0x80000000) this.rtpBase -= 0x100000000
        }
        this.lastRtp = rtp
        const rtpMs = (rtp + this.rtpBase) / RTP_HZ

        // track how late this frame is vs. the earliest any frame has arrived
        const o = arrival - rtpMs
        this.offsets.push({ t: arrival, o })
        while (this.offsets.length && arrival - this.offsets[0].t > LATE_WINDOW_MS) this.offsets.shift()
        const minO = Math.min(...this.offsets.map(x => x.o))
        if (this.base === null || Math.abs(minO - this.base) > 200) {
            this.base = minO // first frame, or the stream jumped (reconnect / clock reset)
        } else {
            // follow clock drift gently so one early frame doesn't shift the schedule
            this.base += Math.max(-0.05, Math.min(0.05, minO - this.base))
        }

        const late = this.offsets.map(x => x.o - this.base)
        const cfg = MODES[this.mode === 'smooth' ? 'smooth' : 'auto']
        const target = Math.min(percentile(late, cfg.pct) + 2, cfg.maxMs)
        if (this.delay < target) this.delay = target // one slightly longer frame, then even again
        else this.delay = Math.max(target, this.delay - CATCHUP_MS_PER_FRAME)

        this.target = target
        this.resyncMs = cfg.resyncMs
        if (this.lastRtpMs !== null) {
            const d = rtpMs - this.lastRtpMs
            if (d > 0 && d < 100) this.frameMs += (d - this.frameMs) * 0.05
        }
        this.lastRtpMs = rtpMs

        // Already past its slot? Shift the schedule so this frame is on time and the
        // ones after it stay evenly spaced. After a long hiccup, tick() drops the
        // backlog that piles up behind it instead of keeping all that latency.
        const behind = arrival - (rtpMs + this.base + this.delay)
        if (behind > 0) {
            this.delay += behind
            this.stats.shifts++
        }
        this.stats.delayMs = this.delay
        this.stats.addedMs = Math.max(0, this.delay - percentile(late, 0.5))
        this.stats.lateP95 = percentile(late, 0.95)
        pacerProbe.delayMs = this.stats.addedMs

        this.queue.push({ frame, rtpMs, arrival })
        while (this.queue.length > MAX_QUEUE) {
            this.queue.shift().frame.close()
            this.stats.dropped++
        }
    }

    private due(q: Queued, t: number) {
        if (isNaN(q.rtpMs) || this.base === null) return true
        // rAF time t is the start of a display frame; what we draw now appears
        // about one vsync later, so show frames whose slot falls before then
        return q.rtpMs + this.base + this.delay <= t + this.vsync * 0.5
    }

    private tick = (t: number) => {
        if (this.destroyed) return
        this.raf = requestAnimationFrame(this.tick)
        if (this.rafLast) {
            this.rafDeltas.push(t - this.rafLast)
            if (this.rafDeltas.length > 60) this.rafDeltas.shift()
            this.vsync = percentile(this.rafDeltas, 0.5)
        }
        this.rafLast = t

        // Hiccup catch-up: carrying more extra delay than resyncMs while frames are
        // queued means a burst arrived after a stall. Skip queued frames (each one
        // skipped takes a frame's worth of delay off) rather than replaying the
        // whole stall late.
        let skipped = 0
        if (this.delay - this.target > this.resyncMs && this.queue.length >= 2) {
            this.stats.resyncs++
            while (this.delay - this.target > this.frameMs && this.queue.length >= 2) {
                this.queue.shift().frame.close()
                this.stats.dropped++
                skipped++
                this.delay = Math.max(this.target, this.delay - this.frameMs)
            }
        }

        let n = 0
        while (n < this.queue.length && this.due(this.queue[n], t)) n++
        if (n === 0) return
        // show the oldest due frame so none are skipped; only catch up (drop) when
        // more than two are overdue, e.g. after the window was hidden
        while (n > 2) {
            this.queue.shift().frame.close()
            this.stats.dropped++
            skipped++
            n--
        }
        const q = this.queue.shift()
        this.show(q, t, skipped)
    }

    private show(q: Queued, t: number, skipped: number) {
        this.current?.close()
        this.current = q.frame
        const drewUpscaled = pacerBridge.upscaler ? pacerBridge.upscaler.renderFrame(q.frame) : false
        if (!drewUpscaled) this.draw(q.frame)

        if (this.lastShownAt) {
            this.samples.push({
                presentMs: t - this.lastShownAt,
                receiveMs: q.arrival - this.lastShownArrival,
                skipped,
                at: t,
            })
            if (this.samples.length > 240) this.samples.shift()
        }
        this.lastShownAt = t
        this.lastShownArrival = q.arrival
        this.stats.shown++
    }

    private draw(f: VideoFrame) {
        const dpr = window.devicePixelRatio || 1
        const cw = Math.max(1, Math.round(this.video.clientWidth * dpr))
        const ch = Math.max(1, Math.round(this.video.clientHeight * dpr))
        if (this.canvas.width !== cw || this.canvas.height !== ch) {
            this.canvas.width = cw; this.canvas.height = ch
        }
        const vw = f.displayWidth, vh = f.displayHeight
        const fit = getComputedStyle(this.video).objectFit
        let x = 0, y = 0, w = cw, h = ch
        if (fit !== 'fill') {
            const s = fit === 'cover' ? Math.max(cw / vw, ch / vh) : Math.min(cw / vw, ch / vh)
            w = Math.round(vw * s); h = Math.round(vh * s)
            x = Math.floor((cw - w) / 2); y = Math.floor((ch - h) / 2)
            if (w < cw || h < ch) { this.ctx.fillStyle = '#000'; this.ctx.fillRect(0, 0, cw, ch) }
        }
        this.ctx.drawImage(f as any, x, y, w, h)
    }
}
