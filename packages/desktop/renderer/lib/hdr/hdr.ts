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
//  - pseudo: for SDR displays (or when the compositor can't do HDR, e.g. Steam Deck
//    Game Mode through Xwayland). The same expansion is rolled back into 0..1 with a
//    soft shoulder, plus local contrast, deeper blacks and vibrance. An optional
//    brightness reserve darkens paper white so highlights keep real headroom when
//    you turn the panel brightness up (works well on OLEDs).

export type HdrMode = 'off' | 'auto' | 'native' | 'pseudo'
export type HdrSignal = 'scrgb' | 'pq'

export interface HdrSettings {
    mode: HdrMode
    signal: HdrSignal // native only
    peak: number // native: brightest highlight, multiple of SDR white (1..10)
    paperWhite: number // native PQ only: nits for SDR white
    boost: number // pseudo: highlight boost before the shoulder (1..3)
    reserve: number // pseudo: brightness reserve, paper white = 1/reserve (1..2)
    knee: number // where highlight expansion starts, 0..1 of the brightest channel (perceptual)
    blackCrush: number // 0..0.08: pull near-black to true black (OLED, compression noise)
    gamma22: boolean // decode SDR with gamma 2.2 (deeper shadows) instead of the sRGB curve
    localContrast: number // 0..1
    vibrance: number // 0.5..2, 1 = unchanged
}

export const DEFAULT_HDR: HdrSettings = {
    mode: 'off',
    signal: 'scrgb',
    peak: 4,
    paperWhite: 203,
    boost: 1.6,
    reserve: 1,
    knee: 0.7,
    blackCrush: 0.015,
    gamma22: true,
    localContrast: 0.2,
    vibrance: 1.1,
}

// Values that make the pseudo path an exact pass-through (used by tests).
export const NEUTRAL_HDR: Omit<HdrSettings, 'mode' | 'signal' | 'gamma22'> = {
    peak: 1, paperWhite: 203, boost: 1, reserve: 1, knee: 0.7, blackCrush: 0, localContrast: 0, vibrance: 1,
}

export const HDR_PRESETS: { id: string; label: string; values: Partial<HdrSettings> }[] = [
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
        boost: c(s.boost, 1, 3, DEFAULT_HDR.boost),
        reserve: c(s.reserve, 1, 2, DEFAULT_HDR.reserve),
        knee: c(s.knee, 0.3, 0.95, DEFAULT_HDR.knee),
        blackCrush: c(s.blackCrush, 0, 0.08, DEFAULT_HDR.blackCrush),
        gamma22: s.gamma22 !== false,
        localContrast: c(s.localContrast, 0, 1, DEFAULT_HDR.localContrast),
        vibrance: c(s.vibrance, 0.5, 2, DEFAULT_HDR.vibrance),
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

// Which output the pipeline should use right now. 0 = off, 1 = native scRGB, 2 = native PQ, 3 = pseudo
export const OUT_OFF = 0, OUT_SCRGB = 1, OUT_PQ = 2, OUT_PSEUDO = 3

export function resolveOutput(s: HdrSettings, floatCtx: boolean, displayHdr: boolean): { out: number; reason: string } {
    if (s.mode === 'off') return { out: OUT_OFF, reason: 'Off' }
    const native = s.signal === 'pq' ? OUT_PQ : OUT_SCRGB
    if (s.mode === 'pseudo') return { out: OUT_PSEUDO, reason: 'Pseudo-HDR (forced)' }
    if (!canvasHdrSupported()) return { out: OUT_PSEUDO, reason: 'This Chromium build has no canvas HDR, using pseudo-HDR' }
    if (!floatCtx) return { out: OUT_PSEUDO, reason: 'No float output buffer, using pseudo-HDR' }
    if (s.mode === 'native') return { out: native, reason: displayHdr ? 'Native HDR' : 'Native HDR (forced, display reports SDR)' }
    return displayHdr
        ? { out: native, reason: 'Native HDR (display is in HDR mode)' }
        : { out: OUT_PSEUDO, reason: 'Display is SDR, using pseudo-HDR' }
}

// GLSL, appended to the compose shader. Input c is gamma-encoded SDR in 0..1.
export const HDR_GLSL = `
uniform int hdrOut;          // 0 off, 1 scRGB, 2 PQ, 3 pseudo
uniform float hdrPeak;       // linear gain at the top of the expansion
uniform float hdrKnee;
uniform float hdrBlack;
uniform float hdrLocal;
uniform float hdrVib;
uniform float hdrReserve;
uniform float hdrPaper;      // PQ: nits for 1.0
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

vec3 hdrProcess(vec3 c, vec2 uv) {
    // 1. black crush, in the gamma domain
    c = max(c - hdrBlack, 0.0) / (1.0 - hdrBlack);

    // 2. local contrast: push luma away from its blurred surroundings
    if (hdrLocal > 0.0) {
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

    if (hdrOut == 1) return srgbEncode(lin);
    if (hdrOut == 2) {
        const mat3 TO2020 = mat3(0.6274, 0.0691, 0.0164, 0.3293, 0.9195, 0.0880, 0.0433, 0.0114, 0.8956);
        return pqEncode(max(TO2020 * lin, 0.0) * hdrPaper);
    }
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
`
