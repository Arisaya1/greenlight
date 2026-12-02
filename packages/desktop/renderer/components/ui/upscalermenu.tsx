import React from 'react'
import { DEFAULT_SETTINGS } from '../../lib/upscaler/upscaler'
import { VideoPipeline } from './usevideopipeline'

// Settings panel for the FSR upscaler. The pipeline itself lives in useVideoPipeline.
export default function UpscalerMenu({ open, onClose, pipeline }: { open: boolean; onClose: () => void; pipeline: VideoPipeline }) {
    const { upscale: settings, status, updateUpscale: update } = pipeline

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
