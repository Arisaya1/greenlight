import React from 'react'
import { Upscaler, UpscalerSettings, UpscalerStatus, DEFAULT_SETTINGS, loadSettings, saveSettings } from '../../lib/upscaler/upscaler'

// Attaches the FSR upscaler to the stream <video> and renders its settings panel.
export default function UpscalerMenu({ open, onClose }: { open: boolean; onClose: () => void }) {
    const [settings, setSettings] = React.useState<UpscalerSettings>(loadSettings)
    const [status, setStatus] = React.useState<UpscalerStatus | null>(null)
    const upscaler = React.useRef<Upscaler | null>(null)
    const settingsRef = React.useRef(settings)
    settingsRef.current = settings

    React.useEffect(() => {
        let video: HTMLVideoElement | null = null
        const attach = () => {
            const v = document.querySelector('#streamComponent video') as HTMLVideoElement | null
            if (v === video) return
            upscaler.current?.destroy()
            upscaler.current = null
            video = v
            if (!v) return
            try {
                const u = new Upscaler(v, settingsRef.current)
                u.onStatus = setStatus
                upscaler.current = u
            } catch (e) {
                console.error('[upscaler] init failed', e)
                setStatus({ active: false, upscaling: false, error: String(e && e.message || e), inSize: [0, 0], outSize: [0, 0], fps: 0, gpuMs: null })
            }
        }
        attach()
        const iv = setInterval(attach, 1000)
        return () => {
            clearInterval(iv)
            upscaler.current?.destroy()
            upscaler.current = null
        }
    }, [])

    const update = (patch: Partial<UpscalerSettings>) => {
        const next = { ...settings, ...patch }
        setSettings(next)
        saveSettings(next)
        upscaler.current?.apply(next)
    }

    const statusText = (() => {
        if (!settings.enabled) return 'Off'
        if (!status) return 'Waiting for video'
        if (status.error) return 'Error: ' + status.error
        if (!status.active) return 'Waiting for video'
        const io = `${status.inSize[0]}×${status.inSize[1]} → ${status.outSize[0]}×${status.outSize[1]}`
        const what = status.upscaling ? 'Upscale + sharpen' : 'Sharpen only'
        return `${what} · ${io} · ${status.fps} fps` + (status.gpuMs !== null ? ` · ${status.gpuMs.toFixed(2)} ms GPU` : '')
    })()

    return (
        <React.Fragment>
            {settings.stats && settings.enabled && (
                <div id="component_upscaler_stats">{statusText}</div>
            )}
            {open && (
                <div id="component_upscaler_menu" onKeyDown={e => e.stopPropagation()} onKeyUp={e => e.stopPropagation()}>
                    <div className="upscaler_head">
                        <strong>Upscaler</strong>
                        <button className="upscaler_close" title="Close" onClick={onClose}><i className="fa-solid fa-xmark"></i></button>
                    </div>

                    <div className="upscaler_seg">
                        <button className={!settings.enabled ? 'on' : ''} onClick={() => update({ enabled: false })}>Off</button>
                        <button className={settings.enabled ? 'on' : ''} onClick={() => update({ enabled: true })}>AMD FSR 1</button>
                    </div>
                    <div className="upscaler_note">
                        Sharpens the stream with RCAS. When the window is bigger than the stream it also upscales with EASU first. About 0.4 ms per frame for a 1080p stream on a GTX 1070.
                    </div>

                    <div className="upscaler_label upscaler_label_row">
                        <span>Sharpness</span>
                        <span>{Math.round((settings.sharpness ?? DEFAULT_SETTINGS.sharpness) * 100)}%</span>
                    </div>
                    <input className="upscaler_range" type="range" min={0} max={1} step={0.05} value={settings.sharpness ?? DEFAULT_SETTINGS.sharpness}
                        disabled={!settings.enabled}
                        title={`How hard RCAS sharpens. 100% is AMD's maximum, 0% only upscales. Double-click resets to ${Math.round(DEFAULT_SETTINGS.sharpness * 100)}%.`}
                        onChange={e => update({ sharpness: parseFloat(e.target.value) })}
                        onDoubleClick={() => update({ sharpness: DEFAULT_SETTINGS.sharpness })}
                        onKeyDown={e => e.stopPropagation()} />

                    <label className="upscaler_opt upscaler_check">
                        <input type="checkbox" checked={settings.denoise} disabled={!settings.enabled} onChange={e => update({ denoise: e.target.checked })} />
                        <span>Don't sharpen noise<small>Sharpens less on grain and compression blocks</small></span>
                    </label>
                    <label className="upscaler_opt">
                        <input type="checkbox" checked={settings.compare} disabled={!settings.enabled} onChange={e => update({ compare: e.target.checked })} />
                        <span>Compare<small>Left half original, right half FSR</small></span>
                    </label>
                    <label className="upscaler_opt">
                        <input type="checkbox" checked={settings.stats} onChange={e => update({ stats: e.target.checked })} />
                        <span>Show stats overlay</span>
                    </label>

                    <div className="upscaler_status">{statusText}</div>
                </div>
            )}
        </React.Fragment>
    )
}
