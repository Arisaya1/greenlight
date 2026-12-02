import React from 'react'
import { FrameTimeMonitor, PacingReport } from '../../lib/framepacing'
import { PacingMode } from '../../lib/framepacer'

// Frame-time graph + diagnosis, toggled from the gamebar. Only measures while open.
export default function FrameTimeOverlay({ open, xPlayer, onClose, pacing, onPacing }: {
    open: boolean; xPlayer: any; onClose: () => void; pacing: PacingMode; onPacing: (m: PacingMode) => void
}) {
    const canvas = React.useRef<HTMLCanvasElement | null>(null)
    const [report, setReport] = React.useState<PacingReport | null>(null)
    const fpsRef = React.useRef(60)

    React.useEffect(() => {
        if (!open) return
        let monitor: FrameTimeMonitor | null = null
        let video: HTMLVideoElement | null = null
        let raf = 0

        const attach = () => {
            const v = document.querySelector('#streamComponent video') as HTMLVideoElement | null
            if (v === video) return
            monitor?.destroy()
            monitor = null
            video = v
            if (v) monitor = new FrameTimeMonitor(v, () => xPlayer?._webrtcClient)
        }
        attach()
        const attachTimer = setInterval(attach, 1000)
        const reportTimer = setInterval(() => {
            if (!monitor) return
            const r = monitor.report()
            if (r.streamFps > 0) fpsRef.current = r.streamFps
            setReport(r)
        }, 500)

        const draw = () => {
            raf = requestAnimationFrame(draw)
            const c = canvas.current
            if (!c || !monitor) return
            const ctx = c.getContext('2d')
            const w = c.width, h = c.height
            ctx.clearRect(0, 0, w, h)
            const s = monitor.samples
            const target = 1000 / fpsRef.current
            const maxMs = Math.max(target * 3, 50)
            const y = (ms: number) => h - Math.min(ms, maxMs) / maxMs * h
            // target line
            ctx.strokeStyle = 'rgba(255,255,255,0.35)'
            ctx.setLineDash([4, 4])
            ctx.beginPath(); ctx.moveTo(0, y(target)); ctx.lineTo(w, y(target)); ctx.stroke()
            ctx.setLineDash([])
            const bw = w / 240
            s.forEach((f, i) => {
                const dev = Math.abs(f.presentMs - target)
                ctx.fillStyle = dev < 2 ? '#2fb36b' : dev < 6 ? '#e0a526' : '#e0453a'
                const top = y(f.presentMs)
                ctx.fillRect(i * bw, top, Math.max(1, bw - 0.5), h - top)
            })
            // network arrival as a thin line on top
            ctx.strokeStyle = '#4aa3ff'
            ctx.beginPath()
            let started = false
            s.forEach((f, i) => {
                if (f.receiveMs === null) return
                const px = i * bw + bw / 2, py = y(f.receiveMs)
                if (!started) { ctx.moveTo(px, py); started = true } else ctx.lineTo(px, py)
            })
            ctx.stroke()
        }
        raf = requestAnimationFrame(draw)

        return () => {
            clearInterval(attachTimer)
            clearInterval(reportTimer)
            cancelAnimationFrame(raf)
            monitor?.destroy()
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open, xPlayer])

    if (!open) return null
    const r = report
    const fmt = (n: number | null | undefined, d = 1) => (n === null || n === undefined ? '–' : n.toFixed(d))

    return (
        <div id="component_frametime_overlay" onKeyDown={e => e.stopPropagation()}>
            <div className="frametime_head">
                <strong>Frame times</strong>
                <button className="frametime_close" title="Close" onClick={onClose}><i className="fa-solid fa-xmark"></i></button>
            </div>
            <div className="frametime_seg">
                <span>Frame pacing</span>
                {(['off', 'auto', 'smooth'] as PacingMode[]).map(m => (
                    <button key={m} className={pacing === m ? 'on' : ''} onClick={() => onPacing(m)}>
                        {m === 'off' ? 'Off' : m === 'auto' ? 'Auto' : 'Smooth'}
                    </button>
                ))}
            </div>
            <canvas ref={canvas} width={480} height={110} />
            <div className="frametime_legend">
                <span><i style={{ background: '#2fb36b' }} />on screen (even)</span>
                <span><i style={{ background: '#e0453a' }} />on screen (late/early)</span>
                <span><i style={{ background: '#4aa3ff' }} />network arrival</span>
            </div>
            {r && (
                <div className="frametime_grid">
                    <span>Stream</span><b>{fmt(r.streamFps)} fps</b>
                    <span>On screen</span><b>{fmt(r.presentFps)} fps</b>
                    <span>Display</span><b>{r.refreshHz || '–'} Hz</b>
                    <span>Frame time</span><b>{fmt(r.presentAvg)} ± {fmt(r.presentStd)} ms</b>
                    <span>Worst 1% / max</span><b>{fmt(r.presentP99)} / {fmt(r.presentMax)} ms</b>
                    <span>Stalls (&gt;2 frames)</span><b>{r.spikes} · net {r.spikeCauses.network} · app {r.spikeCauses.mainThread} · decode {r.spikeCauses.decodeRender}</b>
                    <span>Decoder</span><b>{r.decoder || '–'}{r.hardwareDecode === null ? '' : r.hardwareDecode ? ' (hardware)' : ' (software)'}</b>
                    <span>Network jitter</span><b>± {fmt(r.receiveStd)} ms</b>
                    <span>Added latency</span><b>{r.pacerDelayMs === null ? 'off' : fmt(r.pacerDelayMs) + ' ms'}</b>
                    <span>Skipped (last {r.frames})</span><b>{r.skipped}</b>
                    <span>Decoder drops (1 s)</span><b>{r.decodeDropped}</b>
                    {r.upscalerGpuMs !== null && (<React.Fragment><span>Upscaler GPU</span><b>{fmt(r.upscalerGpuMs)} ms</b></React.Fragment>)}
                </div>
            )}
            {r && (
                <ul className="frametime_causes">
                    {r.causes.map((c, i) => <li key={i}>{c}</li>)}
                </ul>
            )}
        </div>
    )
}
