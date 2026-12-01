import React from 'react'
import { HdrSettings, HDR_PRESETS, OUT_OFF, OUT_SCRGB, OUT_PQ, OUT_PSEUDO, canvasHdrSupported } from '../../lib/hdr/hdr'
import { VideoPipeline } from './usevideopipeline'
import { useSettings } from '../../context/userContext'

const MODES: { id: HdrSettings['mode']; label: string }[] = [
    { id: 'off', label: 'Off' },
    { id: 'auto', label: 'Auto' },
    { id: 'native', label: 'Native' },
    { id: 'pseudo', label: 'Pseudo' },
]

function Slider({ label, value, min, max, step, fmt, title, def, disabled, onChange }: {
    label: string; value: number; min: number; max: number; step: number; fmt: (v: number) => string
    title?: string; def: number; disabled?: boolean; onChange: (v: number) => void
}) {
    return (
        <React.Fragment>
            <div className="upscaler_label upscaler_label_row" title={title}>
                <span>{label}</span>
                <span>{fmt(value)}</span>
            </div>
            <input className="upscaler_range" type="range" min={min} max={max} step={step} value={value} disabled={disabled}
                title={title ? title + ' Double-click to reset.' : 'Double-click to reset.'}
                onChange={e => onChange(parseFloat(e.target.value))}
                onDoubleClick={() => onChange(def)}
                onKeyDown={e => e.stopPropagation()} />
        </React.Fragment>
    )
}

export function hdrStatusText(status: VideoPipeline['status'], hdr: HdrSettings): string {
    if (hdr.mode === 'off') return 'Off'
    if (!status) return 'Waiting for video'
    if (status.error && status.hdrOut === OUT_OFF) return 'Error: ' + status.error
    const out = status.hdrOut === OUT_SCRGB ? 'Native HDR · scRGB'
        : status.hdrOut === OUT_PQ ? 'Native HDR · HDR10 PQ'
            : status.hdrOut === OUT_PSEUDO ? 'Pseudo-HDR' : 'Idle'
    return `${out} — ${status.hdrReason}. Display: ${status.displayHdr ? 'HDR' : 'SDR'}.`
}

// Settings panel for HDR output. The pipeline itself lives in useVideoPipeline.
export default function HdrMenu({ open, onClose, pipeline }: { open: boolean; onClose: () => void; pipeline: VideoPipeline }) {
    const { hdr, status, updateHdr: update } = pipeline
    const { settings, setSettings } = useSettings()
    const [advanced, setAdvanced] = React.useState(false)
    const isLinux = typeof navigator !== 'undefined' && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)
    const nativeOut = status && (status.hdrOut === OUT_SCRGB || status.hdrOut === OUT_PQ)
    const showNative = hdr.mode === 'native' || (hdr.mode === 'auto' && (nativeOut || status?.displayHdr))
    const showPseudo = hdr.mode === 'pseudo' || (hdr.mode === 'auto' && !nativeOut)
    const off = hdr.mode === 'off'
    const pct = (v: number) => Math.round(v * 100) + '%'

    if (!open) return null
    return (
        <div id="component_hdr_menu" onKeyDown={e => e.stopPropagation()} onKeyUp={e => e.stopPropagation()}>
            <div className="upscaler_head">
                <strong>HDR</strong>
                <button className="upscaler_close" title="Close" onClick={onClose}><i className="fa-solid fa-xmark"></i></button>
            </div>

            <div className="upscaler_label">Mode</div>
            <div className="upscaler_seg">
                {MODES.map(m => (
                    <button key={m.id} className={hdr.mode === m.id ? 'on' : ''} onClick={() => update({ mode: m.id })}>{m.label}</button>
                ))}
            </div>
            <div className="hdr_note">
                {hdr.mode === 'auto' && 'Real HDR output when the display is in HDR mode, pseudo-HDR otherwise.'}
                {hdr.mode === 'native' && 'Always outputs real HDR. Highlights clip if the display is not in HDR mode.'}
                {hdr.mode === 'pseudo' && 'HDR look on any display: brighter highlights, deeper blacks, more depth. Good for OLEDs and the Steam Deck.'}
                {hdr.mode === 'off' && 'The stream is an SDR signal. HDR here expands it to HDR (like Windows AutoHDR).'}
            </div>

            {!off && (
                <React.Fragment>
                    <div className="upscaler_label">Preset</div>
                    <div className="upscaler_seg">
                        {HDR_PRESETS.map(p => (
                            <button key={p.id} onClick={() => update(p.values)}>{p.label}</button>
                        ))}
                    </div>

                    {showNative && (
                        <Slider label="Peak brightness" value={hdr.peak} min={1} max={10} step={0.1} def={4}
                            fmt={v => hdr.signal === 'pq' ? `${Math.round(v * hdr.paperWhite)} nits` : `${v.toFixed(1)}× SDR white`}
                            title="How bright the brightest highlights get in native HDR. The display caps it at its own peak."
                            onChange={v => update({ peak: v })} />
                    )}
                    {showPseudo && (
                        <Slider label="Highlight boost" value={hdr.boost} min={1} max={3} step={0.05} def={1.6} fmt={v => v.toFixed(2) + '×'}
                            title="Pseudo-HDR: how hard highlights are pushed before they roll off into white."
                            onChange={v => update({ boost: v })} />
                    )}
                    <Slider label="Local contrast" value={hdr.localContrast} min={0} max={1} step={0.05} def={0.2} fmt={pct}
                        title="Adds depth by lifting detail against its surroundings."
                        onChange={v => update({ localContrast: v })} />
                    <Slider label="Vibrance" value={hdr.vibrance} min={0.5} max={2} step={0.05} def={1.1} fmt={pct}
                        title="Saturation, applied more to muted colours than already-saturated ones."
                        onChange={v => update({ vibrance: v })} />

                    <button className="hdr_advanced" onClick={() => setAdvanced(!advanced)}>
                        <i className={'fa-solid ' + (advanced ? 'fa-chevron-down' : 'fa-chevron-right')}></i> Advanced
                    </button>
                    {advanced && (
                        <React.Fragment>
                            <Slider label="Highlight start" value={hdr.knee} min={0.3} max={0.95} step={0.01} def={0.7} fmt={pct}
                                title="Brightness where expansion begins. Higher leaves more of the picture (and the HUD) at SDR level."
                                onChange={v => update({ knee: v })} />
                            <Slider label="Black crush" value={hdr.blackCrush} min={0} max={0.08} step={0.005} def={0.015} fmt={v => (v * 100).toFixed(1) + '%'}
                                title="Pulls near-black to true black. Hides compression noise in dark scenes on OLEDs."
                                onChange={v => update({ blackCrush: v })} />
                            {showPseudo && (
                                <Slider label="Brightness reserve" value={hdr.reserve} min={1} max={2} step={0.05} def={1} fmt={v => v.toFixed(2) + '×'}
                                    title="Pseudo-HDR: darkens everything except highlights by this much. Raise the screen brightness to match and highlights get real extra headroom."
                                    onChange={v => update({ reserve: v })} />
                            )}

                            <div className="upscaler_label">Shadows</div>
                            <div className="upscaler_seg">
                                <button className={hdr.gamma22 ? 'on' : ''} onClick={() => update({ gamma22: true })}>Gamma 2.2 (deep)</button>
                                <button className={!hdr.gamma22 ? 'on' : ''} onClick={() => update({ gamma22: false })}>sRGB</button>
                            </div>

                            {hdr.mode !== 'pseudo' && (
                                <React.Fragment>
                                    <div className="upscaler_label">Native signal</div>
                                    <div className="upscaler_seg">
                                        <button className={hdr.signal === 'scrgb' ? 'on' : ''} onClick={() => update({ signal: 'scrgb' })}>scRGB (OS white)</button>
                                        <button className={hdr.signal === 'pq' ? 'on' : ''} onClick={() => update({ signal: 'pq' })}>HDR10 PQ</button>
                                    </div>
                                    {hdr.signal === 'pq' && (
                                        <Slider label="Paper white" value={hdr.paperWhite} min={80} max={400} step={1} def={203} fmt={v => Math.round(v) + ' nits'}
                                            title="HDR10: brightness of SDR white (203 nits is the BT.2408 reference)."
                                            onChange={v => update({ paperWhite: v })} />
                                    )}
                                </React.Fragment>
                            )}
                        </React.Fragment>
                    )}
                </React.Fragment>
            )}

            {isLinux && (
                <label className="upscaler_opt upscaler_check" title="Runs Greenlight as a native Wayland app with the color-management protocol, so KDE Plasma (and other compositors that support it) can show real HDR. Takes effect after a restart.">
                    <input type="checkbox" checked={!!settings.video_hdr_wayland}
                        onChange={e => setSettings({ ...settings, video_hdr_wayland: e.target.checked })} />
                    <span>Native HDR on Linux (Wayland)<small>Restart Greenlight to apply. For KDE Plasma with HDR on (Bazzite / Steam Deck desktop mode). Game Mode runs through Xwayland, so it uses pseudo-HDR.</small></span>
                </label>
            )}
            {!canvasHdrSupported() && hdr.mode !== 'off' && hdr.mode !== 'pseudo' && (
                <div className="hdr_note">This build of Chromium doesn&apos;t expose canvas HDR, so only pseudo-HDR is available.</div>
            )}

            <div className="upscaler_status">{hdrStatusText(status, hdr)}</div>
        </div>
    )
}
