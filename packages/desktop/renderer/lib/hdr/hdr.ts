// HDR output for the stream view.
//
// xCloud / xHome streams are SDR (8-bit BT.709), so "HDR" here means inverse tone
// mapping: expand the SDR picture into HDR, the way Windows AutoHDR or RTX HDR do.
//
// Two outputs:
//  - native: the WebGL canvas gets an RGBA16F drawing buffer in extended range
//    (canvas.configureHighDynamicRange, Blink feature CanvasHDR). Values above 1.0
//    are brighter than SDR white, so highlights really go up to the display's peak.
//    Either scRGB (extended sRGB, relative to the OS's SDR white) or HDR10 (PQ,
//    absolute nits, BT.2020).
//  - gamescope: Steam Game Mode with HDR on (Steam Deck OLED, HDR TVs). The window is
//    SDR, but gamescope shows SDR at pow(v, 2.2) * W nits and lets us raise W (see
//    main/gamescope.ts). We ask for W = the brightest highlight and draw normal content
//    darker, so it still lands at paper white: real HDR highlights through an SDR window.
//  - pseudo: for SDR displays (or Game Mode with HDR off, or X11). The same expansion is rolled back into 0..1 with a
//    soft shoulder, plus local contrast, deeper blacks and vibrance. An optional
//    brightness reserve darkens paper white so highlights keep real headroom when
//    you turn the panel brightness up (works well on OLEDs).

export type HdrMode = 'off' | 'auto' | 'native' | 'pseudo'
export type HdrSignal = 'scrgb' | 'pq'

export interface HdrSettings {
    mode: HdrMode
    signal: HdrSignal // native only
    peak: number // native: brightest highlight, multiple of paper white (1..10)
    paperWhite: number // native: nits for SDR white (the brightness of normal content)
    osSdrWhite: number // native scRGB: nits the OS shows SDR white at (Windows "SDR content brightness")
    displayPeak: number // native: the display's real peak in nits; highlights roll off into it instead of clipping
    boost: number // pseudo: highlight boost before the shoulder (1..3)
    reserve: number // pseudo: brightness reserve, paper white = 1/reserve (1..2)
    knee: number // where highlight expansion starts, 0..1 of the brightest channel (perceptual)
    blackCrush: number // 0..0.08: pull near-black to true black (OLED, compression noise)
    gamma22: boolean // decode SDR with gamma 2.2 (deeper shadows) instead of the sRGB curve
    localContrast: number // 0..1
    vibrance: number // 0.5..2, 1 = unchanged
    testPattern: boolean // draw the calibration pattern instead of the stream
}

export const DEFAULT_HDR: HdrSettings = {
    mode: 'off',
    signal: 'scrgb',
    peak: 4,
    paperWhite: 203,
    osSdrWhite: 203,
    displayPeak: 1000,
    boost: 1.6,
    reserve: 1,
    knee: 0.7,
    blackCrush: 0.015,
    gamma22: true,
    localContrast: 0.2,
    vibrance: 1.1,
    testPattern: false,
}

// Values that make the pseudo path an exact pass-through (used by tests).
export const NEUTRAL_HDR: Omit<HdrSettings, 'mode' | 'signal' | 'gamma22'> = {
    peak: 1, paperWhite: 203, osSdrWhite: 203, displayPeak: 10000, testPattern: false, boost: 1, reserve: 1, knee: 0.7, blackCrush: 0, localContrast: 0, vibrance: 1,
}

export const HDR_PRESETS: { id: string; label: string; values: Partial<HdrSettings> }[] = [
    // closest to the source: modest highlight expansion only, no look changes
    { id: 'reference', label: 'Reference', values: { peak: 2.5, boost: 1.25, knee: 0.8, localContrast: 0, vibrance: 1, blackCrush: 0, gamma22: true } },
    { id: 'natural', label: 'Natural', values: { peak: 3, boost: 1.4, knee: 0.75, localContrast: 0.1, vibrance: 1.05, blackCrush: 0.01 } },
    { id: 'balanced', label: 'Balanced', values: { peak: 4, boost: 1.6, knee: 0.7, localContrast: 0.2, vibrance: 1.1, blackCrush: 0.015 } },
    { id: 'vivid', label: 'Vivid', values: { peak: 6, boost: 2.2, knee: 0.6, localContrast: 0.35, vibrance: 1.25, blackCrush: 0.025 } },
]

const STORAGE_KEY = 'greenlight.hdr'

export function clampHdr(s: HdrSettings): HdrSettings {
    const c = (v: number, lo: number, hi: number, d: number) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d)
    return {
        mode: ['off', 'auto', 'native', 'pseudo'].includes(s.mode) ? s.mode : DEFAULT_HDR.mode,
        signal: s.signal === 'pq' ? 'pq' : 'scrgb',
        peak: c(s.peak, 1, 10, DEFAULT_HDR.peak),
        paperWhite: c(s.paperWhite, 80, 400, DEFAULT_HDR.paperWhite),
        osSdrWhite: c(s.osSdrWhite, 80, 480, DEFAULT_HDR.osSdrWhite),
        displayPeak: c(s.displayPeak, 200, 10000, DEFAULT_HDR.displayPeak),
        boost: c(s.boost, 1, 3, DEFAULT_HDR.boost),
        reserve: c(s.reserve, 1, 2, DEFAULT_HDR.reserve),
        knee: c(s.knee, 0.3, 0.95, DEFAULT_HDR.knee),
        blackCrush: c(s.blackCrush, 0, 0.08, DEFAULT_HDR.blackCrush),
        gamma22: s.gamma22 !== false,
        localContrast: c(s.localContrast, 0, 1, DEFAULT_HDR.localContrast),
        vibrance: c(s.vibrance, 0.5, 2, DEFAULT_HDR.vibrance),
        testPattern: s.testPattern === true,
    }
}

export function loadHdrSettings(): HdrSettings {
    try {
        return clampHdr({ ...DEFAULT_HDR, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') })
    } catch {
        return { ...DEFAULT_HDR }
    }
}
export function saveHdrSettings(s: HdrSettings) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(s))
    } catch { /* storage unavailable */ }
}

// The context needs alpha:true for an RGBA16F drawing buffer, so modes that may go
// native get a different WebGL context than plain SDR output.
export function wantsFloatOutput(s: HdrSettings): boolean {
    return s.mode === 'auto' || s.mode === 'native'
}

export function canvasHdrSupported(): boolean {
    return typeof HTMLCanvasElement !== 'undefined' &&
        typeof (HTMLCanvasElement.prototype as any).configureHighDynamicRange === 'function' &&
        typeof WebGL2RenderingContext !== 'undefined' &&
        typeof (WebGL2RenderingContext.prototype as any).drawingBufferStorage === 'function'
}

export function displayIsHdr(): boolean {
    try {
        return matchMedia('(dynamic-range: high)').matches
    } catch {
        return false
    }
}

// Why this window can't be shown in HDR at all (Steam Game Mode, X11), from the main
// process. null when native HDR is possible, or when we can't tell (web UI, tests).
export function nativeHdrBlocker(): string | null {
    try {
        const g = (window as any).Greenlight
        const info = g && typeof g.getDisplayInfo === 'function' ? g.getDisplayInfo() : null
        return info && typeof info.nativeHdrBlocker === 'string' ? info.nativeHdrBlocker : null
    } catch {
        return null
    }
}

// Linux reports its window system, used for clearer status text.
export function displaySession(): string | null {
    try {
        const g = (window as any).Greenlight
        const info = g && typeof g.getDisplayInfo === 'function' ? g.getDisplayInfo() : null
        return info && typeof info.session === 'string' ? info.session : null
    } catch {
        return null
    }
}

// Brightest value the native expansion produces, before the roll-off (nits).
export function highlightNits(s: HdrSettings): number {
    return s.peak * s.paperWhite
}

// Highlight peak that makes the brightest highlight land on the display's peak.
export function peakForDisplay(s: HdrSettings): number {
    return Math.min(10, Math.max(1, Math.round((s.displayPeak / s.paperWhite) * 10) / 10))
}

// Which output the pipeline should use right now. 0 = off, 1 = native scRGB, 2 = native PQ, 3 = pseudo,
// 4 = Steam Game Mode HDR through gamescope's SDR content brightness
export const OUT_OFF = 0, OUT_SCRGB = 1, OUT_PQ = 2, OUT_PSEUDO = 3, OUT_GAMESCOPE = 4

// Whether gamescope is driving the panel in HDR right now (Steam Game Mode with HDR on in
// Steam's display settings). The main process polls it (main/gamescope.ts).
export function gamescopeHdrActive(): boolean {
    try {
        const g = (window as any).Greenlight
        const st = g && typeof g.getGamescopeHdr === 'function' ? g.getGamescopeHdr() : null
        return !!(st && st.available && st.outputHdr)
    } catch {
        return false
    }
}

// The SDR white (nits) to ask gamescope for: the brightest highlight, capped by Display
// peak, and never below paper white. Kept as low as the picture needs, so normal content
// keeps as many 8-bit steps as possible (and the Steam overlay isn't brighter than needed).
export function gamescopeSdrWhite(s: Pick<HdrSettings, 'paperWhite' | 'peak' | 'displayPeak'>): number {
    return Math.round(Math.max(s.paperWhite, Math.min(s.displayPeak, s.peak * s.paperWhite)))
}

// gamescope shows an SDR code v at pow(v, 2.2) * W nits. These mirror the shader.
export function gamescopeEncode(nits: number, sdrWhite: number): number {
    return Math.pow(Math.min(1, Math.max(0, nits / sdrWhite)), 1 / 2.2)
}
export function gamescopeDecode(code: number, sdrWhite: number): number {
    return Math.pow(code, 2.2) * sdrWhite
}
// Scalar version of the shader's rollOff() with the roll-off target W.
export function gamescopeRollOff(nits: number, paperWhite: number, peak: number, target: number): number {
    const P = paperWhite * peak / target
    const mx = nits / target
    const S = 0.75
    if (P > 1 && mx > S) {
        const k = (P - 1) / ((1 - S) * (P - S))
        return (S + (mx - S) / (1 + (mx - S) * k)) * target
    }
    return nits
}

// blocker: the window can't be HDR here (see nativeHdrBlocker). Native values would only
// be clipped to SDR white by the compositor, so even forced Native uses pseudo-HDR.
// gamescopeHdr: Steam Game Mode with gamescope's output in HDR (see gamescopeHdrActive).
export function resolveOutput(s: HdrSettings, floatCtx: boolean, displayHdr: boolean, blocker: string | null = null, gamescopeHdr = false): { out: number; reason: string } {
    if (s.mode === 'off') return { out: OUT_OFF, reason: 'Off' }
    const native = s.signal === 'pq' ? OUT_PQ : OUT_SCRGB
    if (s.mode === 'pseudo') return { out: OUT_PSEUDO, reason: 'Pseudo-HDR (forced)' }
    if (gamescopeHdr) return { out: OUT_GAMESCOPE, reason: `Steam Game Mode HDR: highlights up to ${gamescopeSdrWhite(s)} nits` }
    if (blocker) return { out: OUT_PSEUDO, reason: blocker }
    if (!canvasHdrSupported()) return { out: OUT_PSEUDO, reason: 'This Chromium build has no canvas HDR, using pseudo-HDR' }
    if (!floatCtx) return { out: OUT_PSEUDO, reason: 'No float output buffer, using pseudo-HDR' }
    if (s.mode === 'native') return { out: native, reason: displayHdr ? 'Native HDR' : 'Native HDR (forced, display reports SDR)' }
    return displayHdr
        ? { out: native, reason: 'Native HDR (display is in HDR mode)' }
        : { out: OUT_PSEUDO, reason: 'The OS reports this display as SDR (turn on HDR in the system display settings), using pseudo-HDR' }
}

// Calibration pattern layout (fractions of the canvas, y from the top). The label
// overlay in hdrmenu.tsx uses the same numbers.
export const PATTERN = {
    cols: 8, x0: 0.04, x1: 0.96, gap: 0.012,
    peakRow: [0.10, 0.40] as [number, number], // native: display peak test. pseudo: near-white steps
    blackRow: [0.48, 0.64] as [number, number], // near-black steps through the pipeline
    rampRow: [0.72, 0.84] as [number, number], // 0..100% grey ramp through the pipeline
    peakNits: [400, 600, 800, 1000, 1400, 2000, 4000, 10000],
    whiteSteps: [0.86, 0.88, 0.90, 0.92, 0.94, 0.96, 0.98, 1.0], // SDR signal
    blackSteps: [0, 0.01, 0.02, 0.03, 0.04, 0.06, 0.08, 0.10], // SDR signal
}

// GLSL, appended to the compose shader. Input c is gamma-encoded SDR in 0..1.
export const HDR_GLSL = `
uniform int hdrOut;          // 0 off, 1 scRGB, 2 PQ, 3 pseudo, 4 gamescope
uniform float hdrPeak;       // linear gain at the top of the expansion
uniform float hdrKnee;
uniform float hdrBlack;
uniform float hdrLocal;
uniform float hdrVib;
uniform float hdrReserve;
uniform float hdrPaper;      // native: nits for SDR white
uniform float hdrOsWhite;    // scRGB: nits the compositor shows 1.0 at. gamescope: the SDR white W we set
uniform float hdrDispPeak;   // native: display peak nits (roll-off target)
uniform int hdrGamma22;
uniform sampler2D hdrBlur;   // mipmapped luma for local contrast
uniform float hdrBlurLod;
uniform vec2 hdrBlurTexel;   // 1 / size of the sampled mip

const vec3 W709 = vec3(0.2126, 0.7152, 0.0722);

vec3 hdrDecode(vec3 c) {
    if (hdrGamma22 == 1) return pow(c, vec3(2.2));
    return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
vec3 srgbEncode(vec3 l) {
    vec3 a = abs(l);
    vec3 e = mix(a * 12.92, 1.055 * pow(a, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), a));
    return sign(l) * e; // extended: mirrored below 0, unbounded above 1
}
vec3 sdrEncode(vec3 l) {
    if (hdrGamma22 == 1) return pow(max(l, 0.0), vec3(1.0 / 2.2));
    return srgbEncode(max(l, 0.0));
}
vec3 pqEncode(vec3 nits) {
    vec3 y = pow(clamp(nits / 10000.0, 0.0, 1.0), vec3(0.1593017578125));
    return pow((0.8359375 + 18.8515625 * y) / (1.0 + 18.6875 * y), vec3(78.84375));
}
float blurLuma(vec2 uv) {
    vec2 d = hdrBlurTexel * 0.75;
    float s = textureLod(hdrBlur, uv, hdrBlurLod).r * 0.4;
    s += textureLod(hdrBlur, uv + vec2(d.x, d.y), hdrBlurLod).r * 0.15;
    s += textureLod(hdrBlur, uv + vec2(-d.x, d.y), hdrBlurLod).r * 0.15;
    s += textureLod(hdrBlur, uv + vec2(d.x, -d.y), hdrBlurLod).r * 0.15;
    s += textureLod(hdrBlur, uv + vec2(-d.x, -d.y), hdrBlurLod).r * 0.15;
    return s;
}

// Interleaved gradient noise in 0..1: dithers the 8-bit gamescope output so the darker
// encoding of normal content doesn't band.
float ign(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// Encode absolute nits (BT.709 primaries) for the native outputs, no processing.
vec3 nativeEncode(vec3 nits) {
    if (hdrOut == 4) {
        // gamescope shows code v at pow(v, 2.2) * W nits. +-0.5 LSB of dither keeps
        // 0 at 0 and 1 at 255 after rounding.
        vec3 v = pow(clamp(nits / hdrOsWhite, 0.0, 1.0), vec3(1.0 / 2.2));
        return clamp(v + (ign(gl_FragCoord.xy) - 0.5) / 255.0, 0.0, 1.0);
    }
    if (hdrOut == 2) {
        const mat3 TO2020 = mat3(0.6274, 0.0691, 0.0164, 0.3293, 0.9195, 0.0880, 0.0433, 0.0114, 0.8956);
        return pqEncode(max(TO2020 * nits, 0.0));
    }
    return srgbEncode(nits / hdrOsWhite);
}

// Soft roll-off of highlights into the display's peak: identity below 75% of the
// peak, and the brightest value the expansion can produce lands exactly on the peak.
vec3 rollOff(vec3 nits) {
    float P = hdrPaper * hdrPeak / hdrDispPeak;
    float mx = max(max(nits.r, nits.g), nits.b) / hdrDispPeak;
    const float S = 0.75;
    if (P > 1.0 && mx > S) {
        float k = (P - 1.0) / ((1.0 - S) * (P - S));
        float nm = S + (mx - S) / (1.0 + (mx - S) * k);
        nits *= nm / mx;
    }
    return nits;
}

vec3 hdrProcess(vec3 c, vec2 uv) {
    // 1. black crush, in the gamma domain
    c = max(c - hdrBlack, 0.0) / (1.0 - hdrBlack);

    // 2. local contrast: push luma away from its blurred surroundings
    if (hdrLocal > 0.0 && uv.x >= 0.0) { // uv.x < 0: calibration pattern, no local contrast
        float y = dot(c, W709);
        float yb = max(blurLuma(uv) - hdrBlack, 0.0) / (1.0 - hdrBlack);
        float d = (y - yb) * hdrLocal;
        // fade out towards pure black/white so it doesn't clip
        d *= smoothstep(0.0, 0.08, y) * (1.0 - smoothstep(0.92, 1.0, y) * step(0.0, d));
        c = clamp(c + d, 0.0, 1.0);
    }

    // highlight weight from the brightest channel, so saturated lights count too
    float m = max(max(c.r, c.g), c.b);
    float w = smoothstep(hdrKnee, 1.0, m);
    w *= w;

    vec3 lin = hdrDecode(c);

    // 3. vibrance: boost saturation, more for muted colours than already-saturated ones
    float L = dot(lin, W709);
    float sat = (m - min(min(c.r, c.g), c.b)) / max(m, 1e-4);
    float v = 1.0 + (hdrVib - 1.0) * (1.0 - 0.6 * sat);
    lin = L + (lin - L) * v;
    if (hdrOut != 1) lin = max(lin, 0.0); // only scRGB carries out-of-gamut (negative) values

    // 4. highlight expansion
    lin *= 1.0 + (hdrPeak - 1.0) * w;

    if (hdrOut == 1 || hdrOut == 2 || hdrOut == 4) return nativeEncode(rollOff(lin * hdrPaper));
    // pseudo: paper white down to 1/reserve, then a soft shoulder that lands the
    // brightest possible value exactly on 1.0 (identity when there's nothing to fit)
    lin /= hdrReserve;
    float P = hdrPeak / hdrReserve;
    float mx = max(max(lin.r, lin.g), lin.b);
    const float S = 0.7;
    if (P > 1.0 && mx > S) {
        float k = (P - 1.0) / ((1.0 - S) * (P - S));
        float nm = S + (mx - S) / (1.0 + (mx - S) * k);
        lin *= nm / mx;
    }
    return sdrEncode(clamp(lin, 0.0, 1.0));
}

// Calibration pattern. p: canvas position 0..1, y from the top.
vec3 hdrPattern(vec2 p) {
    const float X0 = ${PATTERN.x0}, X1 = ${PATTERN.x1}, GAP = ${PATTERN.gap};
    float colW = (X1 - X0) / ${PATTERN.cols}.0;
    float fx = (p.x - X0) / colW;
    int col = int(floor(fx));
    float inCol = fract(fx) * colW;
    bool inTile = p.x >= X0 && p.x < X1 && inCol > GAP * 0.5 && inCol < colW - GAP * 0.5;
    float tx = (inCol - GAP * 0.5) / (colW - GAP); // 0..1 inside the tile
    vec2 none = vec2(-1.0);
    bool native = hdrOut == 1 || hdrOut == 2 || hdrOut == 4;

    // row 1
    if (inTile && p.y >= ${PATTERN.peakRow[0]} && p.y < ${PATTERN.peakRow[1]}) {
        float ty = (p.y - ${PATTERN.peakRow[0]}) / (${PATTERN.peakRow[1]} - ${PATTERN.peakRow[0]});
        bool inner = abs(tx - 0.5) < 0.22 && abs(ty - 0.5) < 0.22;
        if (native) {
            // raw nits, unprocessed: the inner square stays visible while the display can show its level
            float steps[8] = float[8](${PATTERN.peakNits.map(v => v.toFixed(1)).join(', ')});
            return nativeEncode(vec3(inner ? steps[col] : 10000.0));
        }
        float w[8] = float[8](${PATTERN.whiteSteps.map(v => v.toFixed(3)).join(', ')});
        return hdrProcess(vec3(inner ? w[col] : 1.0), none);
    }
    // row 2: near-black steps on black
    if (p.y >= ${PATTERN.blackRow[0]} && p.y < ${PATTERN.blackRow[1]}) {
        float b[8] = float[8](${PATTERN.blackSteps.map(v => v.toFixed(3)).join(', ')});
        return hdrProcess(vec3(inTile ? b[col] : 0.0), none);
    }
    // row 3: grey ramp
    if (p.y >= ${PATTERN.rampRow[0]} && p.y < ${PATTERN.rampRow[1]} && p.x >= X0 && p.x < X1) {
        return hdrProcess(vec3((p.x - X0) / (X1 - X0)), none);
    }
    return hdrProcess(vec3(0.0), none);
}
`
