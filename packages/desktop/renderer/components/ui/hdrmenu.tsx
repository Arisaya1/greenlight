import React from 'react'
import { HdrSettings, HDR_PRESETS, DEFAULT_HDR, PATTERN, OUT_OFF, OUT_SCRGB, OUT_PQ, OUT_PSEUDO, OUT_GAMESCOPE, canvasHdrSupported, nativeHdrBlocker, displaySession, highlightNits, peakForDisplay, gamescopeSdrWhite } from '../../lib/hdr/hdr'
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
            : status.hdrOut === OUT_GAMESCOPE ? 'Game Mode HDR'
                : status.hdrOut === OUT_PSEUDO ? 'Pseudo-HDR' : 'Idle'
    const display = status.hdrOut === OUT_GAMESCOPE ? 'HDR (gamescope)' : status.displayHdr ? 'HDR' : 'SDR'
    return `${out} — ${status.hdrReason}. Display: ${display}.`
}

// Labels drawn over the calibration pattern (the pattern itself is in the shader).
function PatternLabels({ native }: { native: boolean }) {
    const colW = (PATTERN.x1 - PATTERN.x0) / PATTERN.cols
    const row = (y: number, labels: string[], title: string) => (
        <React.Fragment>
            <div className="hdr_pattern_title" style={{ top: `calc(${y * 100}% - 30px)`, left: `${PATTERN.x0 * 100}%` }}>{title}</div>
            {labels.map((l, i) => (
                <div key={i} className="hdr_pattern_label" style={{ top: `calc(${y * 100}% - 14px)`, left: `${(PATTERN.x0 + colW * i) * 100}%`, width: `${colW * 100}%` }}>{l}</div>
            ))}
        </React.Fragment>
    )
    return (
        <div id="component_hdr_pattern_labels">
            {native
                ? row(PATTERN.peakRow[0], PATTERN.peakNits.map(n => n + ' nits'), 'Peak: set "Display peak" to the brightest tile whose inner square you can still see')
                : row(PATTERN.peakRow[0], PATTERN.whiteSteps.map(v => Math.round(v * 100) + '%'), 'Near white: every inner square should stay visible (lower Highlight boost if not)')}
            {row(PATTERN.blackRow[0], PATTERN.blackSteps.map(v => Math.round(v * 100) + '%'), 'Near black: 0% should be true black, 2% just visible (adjust Black crush)')}
            {row(PATTERN.rampRow[0], ['0%', '', '', '', '', '', '', '100%'], 'Grey ramp: smooth, no bands or flat ends')}
        </div>
    )
}

// Settings panel for HDR output. The pipeline itself lives in useVideoPipeline.
export default function HdrMenu({ open, onClose, pipeline }: { open: boolean; onClose: () => void; pipeline: VideoPipeline }) {
    const { hdr, status, updateHdr: update } = pipeline
    const { settings, setSettings } = useSettings()
    const [advanced, setAdvanced] = React.useState(false)
    const isLinux = typeof navigator !== 'undefined' && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)
    // Set when this window can't be HDR at all (Steam Game Mode, X11): native sliders would do nothing.
    const blocker = React.useMemo(nativeHdrBlocker, [])
    const session = React.useMemo(displaySession, [])
    // Steam Game Mode with HDR on: real highlights through gamescope's SDR content brightness.
    const gamescopeOut = status?.hdrOut === OUT_GAMESCOPE
    const canvasNativeOut = status && (status.hdrOut === OUT_SCRGB || status.hdrOut === OUT_PQ)
    const nativeOut = !!canvasNativeOut || gamescopeOut
    const showNative = nativeOut || (!blocker && (hdr.mode === 'native' || (hdr.mode === 'auto' && !!status?.displayHdr)))
    // Forced native on a surface the OS calls SDR: everything above SDR white is clipped.
    const nativeOnSdr = !!canvasNativeOut && hdr.mode === 'native' && status?.displayHdr === false
    const gsWhite = gamescopeSdrWhite(hdr)
    const topNits = highlightNits(hdr)
    const peakLimits = topNits > hdr.displayPeak * 0.75
    const showPseudo = hdr.mode === 'pseudo' || (hdr.mode === 'auto' && !nativeOut)
    const off = hdr.mode === 'off'
    const pct = (v: number) => Math.round(v * 100) + '%'

    const nits = (v: number) => Math.round(v) + ' nits'
    const patternOn = hdr.testPattern && !off

    if (!open) return patternOn ? <PatternLabels native={!!nativeOut} /> : null
    return (
        <React.Fragment>
        {patternOn && <PatternLabels native={!!nativeOut} />}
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
                {hdr.mode === 'native' && !blocker && 'Always outputs real HDR, even if the OS says the display is SDR.'}
                {(hdr.mode === 'native' || hdr.mode === 'auto') && blocker && gamescopeOut && <b>Steam Game Mode HDR: Greenlight raises gamescope&apos;s SDR content brightness to {nits(gsWhite)} while the stream is on and draws normal content at paper white, so highlights really reach {nits(gsWhite)}. It goes back when you leave the stream.</b>}
                {(hdr.mode === 'native' || hdr.mode === 'auto') && blocker && !gamescopeOut && <b>No real HDR here. {blocker}</b>}
                {hdr.mode === 'pseudo' && 'HDR look on any display: brighter highlights, deeper blacks, more depth. Good for OLEDs and the Steam Deck.'}
                {hdr.mode === 'off' && 'The stream is an SDR signal. HDR here expands it to HDR (like Windows AutoHDR).'}
            </div>

            {nativeOnSdr && (
                <div className="hdr_note"><b>The OS reports this display as SDR.</b> The window is not being shown in HDR, so everything above SDR white is clipped: Highlight peak and Display peak will look like they do nothing. Turn on HDR in the system display settings (Windows: Use HDR; KDE: Display Configuration › HDR), or use Auto.</div>
            )}

            {!off && (
                <React.Fragment>
                    <div className="upscaler_label">Preset</div>
                    <div className="upscaler_seg">
                        {HDR_PRESETS.map(p => (
                            <button key={p.id} onClick={() => update(p.values)}>{p.label}</button>
                        ))}
                    </div>

                    {showNative && (
                        <Slider label="Highlight peak" value={hdr.peak} min={1} max={10} step={0.1} def={4}
                            fmt={v => `${v.toFixed(1)}× · ${nits(v * hdr.paperWhite)}`}
                            title="How bright the brightest highlights get, as a multiple of paper white. Above Display peak they roll off smoothly instead of clipping."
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

                            {hdr.mode !== 'pseudo' && !gamescopeOut && session !== 'gamescope' && (
                                <React.Fragment>
                                    <div className="upscaler_label">Native signal</div>
                                    <div className="upscaler_seg">
                                        <button className={hdr.signal === 'scrgb' ? 'on' : ''} onClick={() => update({ signal: 'scrgb' })}>scRGB (OS white)</button>
                                        <button className={hdr.signal === 'pq' ? 'on' : ''} onClick={() => update({ signal: 'pq' })}>HDR10 PQ</button>
                                    </div>

                                </React.Fragment>
                            )}
                        </React.Fragment>
                    )}

                    <div className="upscaler_label hdr_section">Calibration</div>
                    <label className="upscaler_opt upscaler_check">
                        <input type="checkbox" checked={hdr.testPattern} onChange={e => update({ testPattern: e.target.checked })} />
                        <span>Show test pattern<small>Replaces the stream while on. Make the window fullscreen first.</small></span>
                    </label>
                    {hdr.testPattern && (
                        <ol className="hdr_steps">
                            {gamescopeOut && <li>First set <b>Highlight peak</b> high and <b>Display peak</b> to 1000 so the tiles have room.</li>}
                            {showNative && <li>Peak row: set <b>Display peak</b> to the brightest tile whose inner square is still visible.</li>}
                            {showNative && !gamescopeOut && hdr.signal === 'scrgb' && <li>Set <b>Windows SDR white</b> to match Settings › Display › HDR › &quot;SDR content brightness&quot; (80 + 4 nits per step on most PCs).</li>}
                            {showNative && <li>Set <b>Paper white</b> to how bright you want normal content (203 nits is the reference, ~100–150 for a dark room).</li>}
                            <li>Black row: raise <b>Black crush</b> until 0% is fully black, but keep 2% visible.</li>
                            {showPseudo && <li>White row: lower <b>Highlight boost</b> if inner squares near 100% vanish.</li>}
                        </ol>
                    )}
                    {showNative && (
                        <React.Fragment>
                            <Slider label="Display peak" value={hdr.displayPeak} min={200} max={4000} step={10} def={1000}
                                fmt={v => nits(v) + (peakLimits ? '' : ' · not limiting')}
                                title="Your display's real maximum brightness (like Max/Peak brightness in a game's HDR menu). Highlights roll off into it instead of clipping. Find it with the test pattern."
                                onChange={v => update({ displayPeak: v })} />
                            <div className="hdr_note">
                                Brightest highlight: {nits(topNits)}{peakLimits ? `, rolled off into ${nits(hdr.displayPeak)}.` : `, below the display peak, so Display peak isn't changing anything yet.`}
                                {gamescopeOut && ` gamescope's SDR content brightness is ${nits(gsWhite)} while streaming, so the Steam overlay is that bright too.`}
                            </div>
                            <button className="hdr_advanced" onClick={() => update({ peak: peakForDisplay(hdr) })}
                                title="Sets Highlight peak so the brightest highlight lands on Display peak, the way a game uses its peak-brightness setting.">
                                <i className="fa-solid fa-sun"></i> Use full display peak ({(peakForDisplay(hdr)).toFixed(1)}×)
                            </button>
                            <Slider label="Paper white" value={hdr.paperWhite} min={80} max={400} step={1} def={203} fmt={nits}
                                title="Brightness of normal (SDR-level) content. 203 nits is the BT.2408 reference."
                                onChange={v => update({ paperWhite: v })} />
                            {hdr.signal === 'scrgb' && !gamescopeOut && (
                                <Slider label="Windows SDR white" value={hdr.osSdrWhite} min={80} max={480} step={1} def={203} fmt={nits}
                                    title="The OS's SDR white level (Windows: Settings › Display › HDR › SDR content brightness). Lets scRGB output hit exact nits."
                                    onChange={v => update({ osSdrWhite: v })} />
                            )}
                        </React.Fragment>
                    )}
                    <button className="hdr_advanced" onClick={() => update({ ...DEFAULT_HDR, mode: hdr.mode })} title="Reset all HDR settings (keeps the mode)">
                        <i className="fa-solid fa-rotate-left"></i> Reset to defaults
                    </button>
                </React.Fragment>
            )}

            {isLinux && (
                <label className="upscaler_opt upscaler_check" title="Runs Greenlight as a native Wayland app with the color-management protocol, so KDE Plasma (and other compositors that support it) can show real HDR. Takes effect after a restart.">
                    <input type="checkbox" checked={!!settings.video_hdr_wayland}
                        onChange={e => setSettings({ ...settings, video_hdr_wayland: e.target.checked })} />
                    <span>Native HDR on Linux (Wayland)<small>{session === 'gamescope'
                        ? 'Not needed in Steam Game Mode: turn on HDR in Steam\'s display settings and Auto uses Game Mode HDR. This option is for Desktop Mode (KDE Plasma with HDR on). Restart to apply.'
                        : 'Restart Greenlight to apply. For KDE Plasma with HDR on (Bazzite / Steam Deck desktop mode).' + (session ? ` Running on: ${session === 'wayland' ? 'Wayland' : 'X11'}.` : '')}</small></span>
                </label>
            )}
            {!canvasHdrSupported() && hdr.mode !== 'off' && hdr.mode !== 'pseudo' && (
                <div className="hdr_note">This build of Chromium doesn&apos;t expose canvas HDR, so only pseudo-HDR is available.</div>
            )}

            <div className="upscaler_status">{hdrStatusText(status, hdr)}</div>
        </div>
        </React.Fragment>
    )
}
