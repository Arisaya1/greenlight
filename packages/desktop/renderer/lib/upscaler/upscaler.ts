// Real-time upscaler/sharpener for the stream <video>: AMD FidelityFX Super Resolution 1
// (EASU + RCAS) in WebGL2, drawn on a canvas laid over the video.
//
// Game streams are mostly soft because of video compression, not because they are low
// resolution, so the work is split:
//   - EASU (edge-adaptive upsampling) only runs when the video is shown larger than it is
//     encoded, e.g. a 720p stream in a 1080p window or a 1080p stream on a 1440p screen.
//   - RCAS (contrast-adaptive sharpening) always runs, at the output size when upscaling
//     and at the stream's own size otherwise.
// Both are ported from ffx_fsr1.h (MIT, Copyright (c) 2021 Advanced Micro Devices, Inc.).
//
// The present pass also runs the HDR stage (native or pseudo, see ../hdr/hdr.ts).
// FSR and HDR are independent: either can run on its own.
import { upscalerProbe } from '../framepacing'
import { pacerBridge } from '../framepacer'
import { HdrSettings, DEFAULT_HDR, HDR_GLSL, OUT_OFF, OUT_SCRGB, OUT_PQ, OUT_PSEUDO, OUT_GAMESCOPE, wantsFloatOutput, resolveOutput, displayIsHdr, nativeHdrBlocker, clampHdr, gamescopeHdrActive, gamescopeSdrWhite } from '../hdr/hdr'

export interface UpscalerSettings {
    enabled: boolean
    sharpness: number // 0..1: RCAS strength, 1 = AMD's maximum (0 stops), 0 = no sharpening
    denoise: boolean // RCAS noise guard: sharpen less where the picture is grainy or blocky
    compare: boolean // split screen: original on the left, FSR on the right
    stats: boolean
}

export const DEFAULT_SETTINGS: UpscalerSettings = { enabled: false, sharpness: 0.6, denoise: true, compare: false, stats: false }
const STORAGE_KEY = 'greenlight.upscaler.fsr'
const OLD_STORAGE_KEY = 'greenlight.upscaler' // CNN shader settings from before FSR

export function loadSettings(): UpscalerSettings {
    try {
        localStorage.removeItem(OLD_STORAGE_KEY)
        return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') }
    } catch {
        return { ...DEFAULT_SETTINGS }
    }
}
export function saveSettings(s: UpscalerSettings) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(s))
}

export interface UpscalerStatus {
    active: boolean // drew an FSR frame last time
    upscaling: boolean // EASU ran (output larger than the stream)
    error: string | null
    inSize: [number, number]
    outSize: [number, number]
    fps: number
    gpuMs: number | null
    hdrOut: number // OUT_* from hdr.ts: what the last frame was drawn as
    hdrReason: string
    displayHdr: boolean
}

export const EMPTY_STATUS: UpscalerStatus = { active: false, upscaling: false, error: null, inSize: [0, 0], outSize: [0, 0], fps: 0, gpuMs: null, hdrOut: OUT_OFF, hdrReason: 'Off', displayHdr: false }

const VS = `#version 300 es
in vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }`

// EASU: 12-tap edge-adaptive Lanczos-like upsampler. Reads and writes in texture order
// (row 0 = top of the picture), so fragment row y is output row y.
export const EASU_FS = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D src;
uniform vec4 con0; // in/out scale xy, half-pixel offset zw
out vec4 o;

ivec2 maxP;
vec3 tap(ivec2 p) { return texelFetch(src, clamp(p, ivec2(0), maxP), 0).rgb; }
float luma2(vec3 c) { return c.b * 0.5 + (c.r * 0.5 + c.g); }

void setF(inout vec2 dir, inout float len, vec2 pp, int corner,
          float lA, float lB, float lC, float lD, float lE) {
    float w = corner == 0 ? (1.0 - pp.x) * (1.0 - pp.y)
            : corner == 1 ? pp.x * (1.0 - pp.y)
            : corner == 2 ? (1.0 - pp.x) * pp.y
            : pp.x * pp.y;
    float dc = lD - lC, cb = lC - lB;
    float lenX = 1.0 / max(max(abs(dc), abs(cb)), 1e-8);
    float dirX = lD - lB;
    dir.x += dirX * w;
    lenX = clamp(abs(dirX) * lenX, 0.0, 1.0);
    len += lenX * lenX * w;
    float ec = lE - lC, ca = lC - lA;
    float lenY = 1.0 / max(max(abs(ec), abs(ca)), 1e-8);
    float dirY = lE - lA;
    dir.y += dirY * w;
    lenY = clamp(abs(dirY) * lenY, 0.0, 1.0);
    len += lenY * lenY * w;
}

void tapF(inout vec3 aC, inout float aW, vec2 off, vec2 dir, vec2 len, float lob, float clp, vec3 c) {
    vec2 v = vec2(off.x * dir.x + off.y * dir.y, off.x * -dir.y + off.y * dir.x) * len;
    float d2 = min(v.x * v.x + v.y * v.y, clp);
    float wB = 0.4 * d2 - 1.0;
    float wA = lob * d2 - 1.0;
    wB *= wB;
    wA *= wA;
    wB = 1.5625 * wB - 0.5625;
    float w = wB * wA;
    aC += c * w;
    aW += w;
}

void main() {
    maxP = textureSize(src, 0) - 1;
    vec2 pp = floor(gl_FragCoord.xy) * con0.xy + con0.zw;
    vec2 fp = floor(pp);
    pp -= fp;
    ivec2 i0 = ivec2(fp);
    //    b c
    //  e f g h
    //  i j k l
    //    n o
    vec3 bC = tap(i0 + ivec2(0, -1)), cC = tap(i0 + ivec2(1, -1));
    vec3 eC = tap(i0 + ivec2(-1, 0)), fC = tap(i0), gC = tap(i0 + ivec2(1, 0)), hC = tap(i0 + ivec2(2, 0));
    vec3 iC = tap(i0 + ivec2(-1, 1)), jC = tap(i0 + ivec2(0, 1)), kC = tap(i0 + ivec2(1, 1)), lC = tap(i0 + ivec2(2, 1));
    vec3 nC = tap(i0 + ivec2(0, 2)), oC = tap(i0 + ivec2(1, 2));
    float bL = luma2(bC), cL = luma2(cC), eL = luma2(eC), fL = luma2(fC), gL = luma2(gC), hL = luma2(hC);
    float iL = luma2(iC), jL = luma2(jC), kL = luma2(kC), lL = luma2(lC), nL = luma2(nC), oL = luma2(oC);

    vec2 dir = vec2(0.0);
    float len = 0.0;
    setF(dir, len, pp, 0, bL, eL, fL, gL, jL);
    setF(dir, len, pp, 1, cL, fL, gL, hL, kL);
    setF(dir, len, pp, 2, fL, iL, jL, kL, nL);
    setF(dir, len, pp, 3, gL, jL, kL, lL, oL);

    vec2 dir2 = dir * dir;
    float dirR = dir2.x + dir2.y;
    bool zro = dirR < 1.0 / 32768.0;
    dirR = zro ? 1.0 : inversesqrt(dirR);
    dir.x = zro ? 1.0 : dir.x;
    dir *= dirR;
    len = len * 0.5;
    len *= len;
    float stretch = (dir.x * dir.x + dir.y * dir.y) / max(abs(dir.x), abs(dir.y));
    vec2 len2 = vec2(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
    float lob = 0.5 + ((1.0 / 4.0 - 0.04) - 0.5) * len;
    float clp = 1.0 / lob;

    vec3 aC = vec3(0.0);
    float aW = 0.0;
    tapF(aC, aW, vec2( 0.0, -1.0) - pp, dir, len2, lob, clp, bC);
    tapF(aC, aW, vec2( 1.0, -1.0) - pp, dir, len2, lob, clp, cC);
    tapF(aC, aW, vec2(-1.0,  1.0) - pp, dir, len2, lob, clp, iC);
    tapF(aC, aW, vec2( 0.0,  1.0) - pp, dir, len2, lob, clp, jC);
    tapF(aC, aW, vec2( 0.0,  0.0) - pp, dir, len2, lob, clp, fC);
    tapF(aC, aW, vec2(-1.0,  0.0) - pp, dir, len2, lob, clp, eC);
    tapF(aC, aW, vec2( 1.0,  1.0) - pp, dir, len2, lob, clp, kC);
    tapF(aC, aW, vec2( 2.0,  1.0) - pp, dir, len2, lob, clp, lC);
    tapF(aC, aW, vec2( 2.0,  0.0) - pp, dir, len2, lob, clp, hC);
    tapF(aC, aW, vec2( 1.0,  0.0) - pp, dir, len2, lob, clp, gC);
    tapF(aC, aW, vec2( 1.0,  2.0) - pp, dir, len2, lob, clp, oC);
    tapF(aC, aW, vec2( 0.0,  2.0) - pp, dir, len2, lob, clp, nC);

    // deringing: clamp to the 2x2 around the sample point
    vec3 mn = min(min(fC, gC), min(jC, kC));
    vec3 mx = max(max(fC, gC), max(jC, kC));
    o = vec4(clamp(aC / aW, mn, mx), 1.0);
}`

// RCAS: 5-tap sharpener whose strength is limited per pixel so it can't clip or ring.
export const RCAS_FS = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D src;
uniform float sharp; // exp2(-stops), 0 = off
uniform int denoise;
out vec4 o;
#define RCAS_LIMIT (0.25 - (1.0 / 16.0))

void main() {
    ivec2 mx = textureSize(src, 0) - 1;
    ivec2 sp = ivec2(gl_FragCoord.xy);
    //    b
    //  d e f
    //    h
    vec3 b = texelFetch(src, clamp(sp + ivec2(0, -1), ivec2(0), mx), 0).rgb;
    vec3 d = texelFetch(src, clamp(sp + ivec2(-1, 0), ivec2(0), mx), 0).rgb;
    vec3 e = texelFetch(src, sp, 0).rgb;
    vec3 f = texelFetch(src, clamp(sp + ivec2(1, 0), ivec2(0), mx), 0).rgb;
    vec3 h = texelFetch(src, clamp(sp + ivec2(0, 1), ivec2(0), mx), 0).rgb;

    vec3 mn4 = min(min(b, d), min(f, h));
    vec3 mx4 = max(max(b, d), max(f, h));
    vec3 hitMin = min(mn4, e) / (4.0 * mx4 + 1e-5);
    vec3 hitMax = (1.0 - max(mx4, e)) / (4.0 * mn4 - 4.0 - 1e-5);
    vec3 lobeRGB = max(-hitMin, hitMax);
    float lobe = max(-RCAS_LIMIT, min(max(lobeRGB.r, max(lobeRGB.g, lobeRGB.b)), 0.0)) * sharp;

    if (denoise == 1) {
        float bL = b.b * 0.5 + (b.r * 0.5 + b.g);
        float dL = d.b * 0.5 + (d.r * 0.5 + d.g);
        float eL = e.b * 0.5 + (e.r * 0.5 + e.g);
        float fL = f.b * 0.5 + (f.r * 0.5 + f.g);
        float hL = h.b * 0.5 + (h.r * 0.5 + h.g);
        float nz = 0.25 * (bL + dL + fL + hL) - eL;
        float range = max(max(max(bL, dL), max(eL, fL)), hL) - min(min(min(bL, dL), min(eL, fL)), hL);
        nz = clamp(abs(nz) / max(range, 1e-5), 0.0, 1.0);
        lobe *= -0.5 * nz + 1.0;
    }

    o = vec4(clamp((lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0), 0.0, 1.0), 1.0);
}`

// Luma of the source frame, for the HDR local-contrast blur.
const LUMA_FS = `#version 300 es
precision highp float;
uniform sampler2D src;
out vec4 o;
void main() {
    vec3 c = texelFetch(src, ivec2(gl_FragCoord.xy), 0).rgb;
    o = vec4(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0, 0.0, 1.0);
}`

// Present: place the FSR image in the letterbox rect (flipping to screen order), with an
// optional split against the plain bilinear video for comparison, then the HDR stage.
// With FSR off, img is the source frame itself.
const PRESENT_FS = `#version 300 es
precision highp float;
uniform sampler2D img; // FSR output
uniform sampler2D src; // original frame
uniform vec4 rect; // x, y (bottom origin), w, h in canvas pixels
uniform float split; // canvas x where FSR starts, or < 0 for no split
uniform int hdrShowPattern;
uniform vec2 canvasSize;
out vec4 o;
${HDR_GLSL}
void main() {
    if (hdrShowPattern == 1 && hdrOut != 0) {
        o = vec4(hdrPattern(vec2(gl_FragCoord.x / canvasSize.x, 1.0 - gl_FragCoord.y / canvasSize.y)), 1.0);
        return;
    }
    vec2 uv = (gl_FragCoord.xy - rect.xy) / rect.zw;
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) { o = vec4(0.0, 0.0, 0.0, 1.0); return; }
    uv.y = 1.0 - uv.y;
    vec3 rgb;
    if (split >= 0.0 && abs(gl_FragCoord.x - split) < 1.0) { o = vec4(1.0, 1.0, 1.0, 1.0); return; }
    if (split >= 0.0 && gl_FragCoord.x < split) rgb = texture(src, uv).rgb;
    else rgb = texture(img, uv).rgb;
    rgb = clamp(rgb, 0.0, 1.0);
    if (hdrOut != 0) rgb = hdrProcess(rgb, uv);
    o = vec4(rgb, 1.0);
}`

interface Target { fbo: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number }
interface Prog { prog: WebGLProgram; loc: Record<string, WebGLUniformLocation | null> }

export class Upscaler {
    private gl: WebGL2RenderingContext
    private canvas: HTMLCanvasElement
    private video: HTMLVideoElement | HTMLImageElement
    private settings: UpscalerSettings
    private hdr: HdrSettings
    private floatCtx: boolean // context created with alpha, so it can hold an RGBA16F drawing buffer
    private bufMode = '' // drawing buffer config last applied: size + format
    private floatRefused = false // driver wouldn't give us an RGBA16F drawing buffer
    private blur: { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number; levels: number } | null = null
    private mql: MediaQueryList | null = null
    // fixed for the process: the window system can't change without a restart
    private blocker: string | null = nativeHdrBlocker()
    // Steam Game Mode: is gamescope's output HDR (re-read once a second, the user can
    // toggle it in Steam), and the SDR content brightness we last asked gamescope for.
    private gamescopeHdr = false
    private gamescopeCheckedAt = -1e9
    private sdrWhiteSent: number | null = null
    private onDisplayChange = () => { if (!pacerBridge.pacer) this.render() }
    private vbo: WebGLBuffer
    private srcTex: WebGLTexture
    private easuProg: Prog
    private rcasProg: Prog
    private presentProg: Prog
    private lumaProg: Prog
    private easuTarget: Target | null = null
    private rcasTarget: Target | null = null
    private rvfc = 0
    private ro: ResizeObserver
    private destroyed = false
    private timerExt: any
    private queries: WebGLQuery[] = []
    private frames = 0
    private fpsT0 = performance.now()
    status: UpscalerStatus = { ...EMPTY_STATUS }
    onStatus: ((s: UpscalerStatus) => void) | null = null
    outputOverride: [number, number] | null = null // tests: fixed canvas size

    constructor(video: HTMLVideoElement | HTMLImageElement, settings: UpscalerSettings, hdr: HdrSettings = DEFAULT_HDR) {
        this.video = video
        this.settings = { ...settings }
        this.hdr = clampHdr(hdr)
        this.floatCtx = wantsFloatOutput(this.hdr)
        const canvas = document.createElement('canvas')
        canvas.id = 'component_streamcomponent_upscaler'
        Object.assign(canvas.style, {
            position: 'absolute', left: '0', top: '0', width: '100%', height: '100%',
            pointerEvents: 'none', zIndex: '96', display: 'none',
        })
        video.parentElement.style.position = video.parentElement.style.position || 'fixed'
        video.parentElement.appendChild(canvas)
        this.canvas = canvas
        // An RGBA16F drawing buffer (native HDR) needs alpha:true; we always write alpha = 1.
        const gl = canvas.getContext('webgl2', this.floatCtx
            ? { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, powerPreference: 'high-performance' }
            : { alpha: false, antialias: false, depth: false, desynchronized: true, powerPreference: 'high-performance' })
        if (!gl) throw new Error('WebGL2 not available')
        // Enabling the extension is what lets the drawing buffer be RGBA16F for native HDR.
        // FSR itself only needs RGBA8, so missing support just means pseudo-HDR.
        if (this.floatCtx) gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')
        this.gl = gl
        this.timerExt = gl.getExtension('EXT_disjoint_timer_query_webgl2')
        this.vbo = gl.createBuffer()
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
        this.srcTex = this.makeTex(1, 1)
        this.easuProg = this.link(EASU_FS)
        this.rcasProg = this.link(RCAS_FS)
        this.presentProg = this.link(PRESENT_FS)
        this.lumaProg = this.link(LUMA_FS)
        // while the frame pacer runs it hands us each frame at its scheduled time
        // (renderFrame), so the video-driven paths stand down
        this.ro = new ResizeObserver(() => { if (!pacerBridge.pacer) this.render() })
        this.ro.observe(video)
        pacerBridge.upscaler = this
        try {
            this.mql = matchMedia('(dynamic-range: high)')
            this.mql.addEventListener('change', this.onDisplayChange)
        } catch { this.mql = null }
        if (video instanceof HTMLVideoElement) {
            const loop = () => {
                if (this.destroyed) return
                this.rvfc = video.requestVideoFrameCallback(loop)
                if (!pacerBridge.pacer) this.render()
            }
            this.rvfc = video.requestVideoFrameCallback(loop)
        }
        this.render()
        this.emit(true)
    }

    apply(settings: UpscalerSettings) {
        this.settings = { ...settings }
        this.status.error = null
        this.render()
        this.emit(true)
    }

    applyHdr(hdr: HdrSettings) {
        this.hdr = clampHdr(hdr)
        this.render()
        this.emit(true)
    }

    // True when the new HDR settings need a differently configured WebGL context
    // (the owner then recreates the pipeline).
    needsRecreate(hdr: HdrSettings): boolean {
        return wantsFloatOutput(clampHdr(hdr)) !== this.floatCtx
    }

    destroy() {
        this.syncSdrWhite(null)
        this.destroyed = true
        upscalerProbe.active = false
        upscalerProbe.gpuMs = null
        if (pacerBridge.upscaler === this) pacerBridge.upscaler = null
        if (this.video instanceof HTMLVideoElement) this.video.cancelVideoFrameCallback(this.rvfc)
        this.ro.disconnect()
        this.mql?.removeEventListener('change', this.onDisplayChange)
        this.freeTarget(this.easuTarget)
        this.freeTarget(this.rcasTarget)
        this.freeBlur()
        const lose = this.gl.getExtension('WEBGL_lose_context')
        if (lose) lose.loseContext()
        this.canvas.remove()
    }

    // ---------- GL helpers ----------
    private makeTex(w: number, h: number): WebGLTexture {
        const gl = this.gl
        const t = gl.createTexture()
        gl.bindTexture(gl.TEXTURE_2D, t)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
        return t
    }

    // Reuses `t` when it already has this size.
    private target(t: Target | null, w: number, h: number): Target {
        if (t && t.w === w && t.h === h) return t
        this.freeTarget(t)
        const gl = this.gl
        const tex = this.makeTex(w, h)
        const fbo = gl.createFramebuffer()
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
        const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
        if (st !== gl.FRAMEBUFFER_COMPLETE) throw new Error('framebuffer incomplete: 0x' + st.toString(16))
        return { fbo, tex, w, h }
    }

    private freeTarget(t: Target | null) {
        if (!t) return
        this.gl.deleteTexture(t.tex)
        this.gl.deleteFramebuffer(t.fbo)
    }

    private link(fs: string): Prog {
        const gl = this.gl
        const mk = (type: number, src: string) => {
            const s = gl.createShader(type)
            gl.shaderSource(s, src)
            gl.compileShader(s)
            if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
                const log = gl.getShaderInfoLog(s)
                gl.deleteShader(s)
                throw new Error('shader compile failed: ' + log)
            }
            return s
        }
        const prog = gl.createProgram()
        const v = mk(gl.VERTEX_SHADER, VS), f = mk(gl.FRAGMENT_SHADER, fs)
        gl.attachShader(prog, v); gl.attachShader(prog, f)
        gl.bindAttribLocation(prog, 0, 'a')
        gl.linkProgram(prog)
        gl.deleteShader(v); gl.deleteShader(f)
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('link failed: ' + gl.getProgramInfoLog(prog))
        const loc: Record<string, WebGLUniformLocation | null> = {}
        const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS)
        for (let i = 0; i < n; i++) {
            const name = gl.getActiveUniform(prog, i).name
            loc[name] = gl.getUniformLocation(prog, name)
        }
        return { prog, loc }
    }

    // Draws `prog` (already in use, uniforms set) reading `tex` into `out`.
    private pass(prog: Prog, tex: WebGLTexture, out: Target) {
        const gl = this.gl
        gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo)
        gl.viewport(0, 0, out.w, out.h)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, tex)
        gl.uniform1i(prog.loc.src, 0)
        this.draw()
    }

    private draw() {
        const gl = this.gl
        gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo)
        gl.enableVertexAttribArray(0)
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
    }

    // Rect the video content occupies inside the element, honouring object-fit.
    private contentRect(cw: number, ch: number, vw: number, vh: number): [number, number, number, number] {
        const fit = getComputedStyle(this.video).objectFit
        if (fit === 'fill') return [0, 0, cw, ch]
        const s = fit === 'cover' ? Math.max(cw / vw, ch / vh) : Math.min(cw / vw, ch / vh)
        const w = Math.round(vw * s), h = Math.round(vh * s)
        return [Math.floor((cw - w) / 2), Math.floor((ch - h) / 2), w, h]
    }

    // Which HDR output is in effect right now; also refreshes the HDR status fields.
    private resolveHdr(): number {
        const displayHdr = displayIsHdr()
        if (this.blocker && this.hdr.mode !== 'off') {
            const now = performance.now()
            if (now - this.gamescopeCheckedAt > 1000) {
                this.gamescopeCheckedAt = now
                this.gamescopeHdr = gamescopeHdrActive()
            }
        }
        const res = resolveOutput(this.hdr, this.floatCtx && !this.floatRefused, displayHdr, this.blocker, this.gamescopeHdr)
        this.status.displayHdr = displayHdr
        this.status.hdrReason = this.floatRefused && res.out === OUT_PSEUDO && this.hdr.mode !== 'pseudo'
            ? 'GPU refused the HDR buffer, using pseudo-HDR' : res.reason
        return res.out
    }

    // True when FSR or HDR has something to draw.
    private wantsDraw(): boolean {
        if (this.destroyed || this.status.error !== null || this.gl.isContextLost()) return false
        return this.settings.enabled || this.hdr.mode !== 'off'
    }

    // Called by the frame pacer. Returns false when FSR and HDR are both off so the pacer
    // draws the frame itself.
    renderFrame(frame: VideoFrame): boolean {
        if (!this.wantsDraw()) {
            if (this.canvas.style.display !== 'none') this.render() // hides the canvas
            return false
        }
        this.render(frame)
        return this.canvas.style.display !== 'none'
    }

    // Game Mode HDR: gamescope's SDR white follows the settings while we draw with
    // OUT_GAMESCOPE, and goes back to what it was otherwise.
    private syncSdrWhite(nits: number | null) {
        if (nits === this.sdrWhiteSent) return
        this.sdrWhiteSent = nits
        try {
            const g = (window as any).Greenlight
            if (g && typeof g.setGamescopeSdrWhite === 'function') g.setGamescopeSdrWhite(nits)
        } catch { /* no bridge (tests, web UI) */ }
    }

    private hide() {
        this.syncSdrWhite(null)
        this.canvas.style.display = 'none'
        this.status.active = false
        this.status.hdrOut = OUT_OFF
        this.emit()
    }

    render(frame?: VideoFrame) {
        if (this.destroyed) return
        const v = this.video
        const vw = frame ? frame.displayWidth : v instanceof HTMLVideoElement ? v.videoWidth : v.naturalWidth
        const vh = frame ? frame.displayHeight : v instanceof HTMLVideoElement ? v.videoHeight : v.naturalHeight
        const out = this.resolveHdr()
        if (!this.wantsDraw() || (!this.settings.enabled && out === OUT_OFF) || !vw || !vh) {
            this.hide()
            return
        }
        try {
            this.drawFrame(frame, vw, vh, out)
        } catch (e) {
            console.error('[upscaler] render failed', e)
            this.status.error = String(e && e.message || e)
            this.canvas.style.display = 'none'
            this.status.active = false
            this.status.hdrOut = OUT_OFF
            this.emit(true)
        }
    }

    private freeBlur() {
        if (!this.blur) return
        this.gl.deleteTexture(this.blur.tex)
        this.gl.deleteFramebuffer(this.blur.fbo)
        this.blur = null
    }

    // Luma at video size with a full mip chain; the HDR local-contrast step samples a
    // high mip of it as the "surroundings" of each pixel.
    private renderBlur(vw: number, vh: number) {
        const gl = this.gl
        if (!this.blur || this.blur.w !== vw || this.blur.h !== vh) {
            this.freeBlur()
            const levels = Math.floor(Math.log2(Math.max(vw, vh))) + 1
            const tex = gl.createTexture()
            gl.bindTexture(gl.TEXTURE_2D, tex)
            gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, vw, vh)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
            const fbo = gl.createFramebuffer()
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
            this.blur = { tex, fbo, w: vw, h: vh, levels }
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blur.fbo)
        gl.viewport(0, 0, vw, vh)
        gl.useProgram(this.lumaProg.prog)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, this.srcTex)
        gl.uniform1i(this.lumaProg.loc.src, 0)
        this.draw()
        gl.bindTexture(gl.TEXTURE_2D, this.blur.tex)
        gl.generateMipmap(gl.TEXTURE_2D)
    }

    // Size the drawing buffer and switch it between SDR RGBA8 and HDR RGBA16F.
    // Returns the output actually in effect (float may be refused by the driver).
    private configureOutput(cw: number, ch: number, out: number): number {
        const gl = this.gl as any
        const float = out === OUT_SCRGB || out === OUT_PQ
        const key = `${cw}x${ch}:${float ? (out === OUT_PQ ? 'pq' : 'scrgb') : 'sdr'}`
        if (key === this.bufMode) return out
        if (this.canvas.width !== cw || this.canvas.height !== ch) {
            this.canvas.width = cw; this.canvas.height = ch
        }
        if (this.floatCtx && typeof gl.drawingBufferStorage === 'function') {
            try {
                gl.drawingBufferColorSpace = out === OUT_PQ ? 'rec2100-pq' : 'srgb'
                gl.drawingBufferStorage(float ? gl.RGBA16F : gl.RGBA8, cw, ch)
                const c = this.canvas as any
                if (typeof c.configureHighDynamicRange === 'function') c.configureHighDynamicRange({ mode: float ? 'extended' : 'default' })
            } catch (e) {
                console.warn('[hdr] could not configure the drawing buffer', e)
            }
            if (float && (gl.drawingBufferFormat !== gl.RGBA16F || (out === OUT_PQ && gl.drawingBufferColorSpace !== 'rec2100-pq'))) {
                console.warn('[hdr] float HDR drawing buffer refused, falling back to pseudo-HDR')
                this.bufMode = ''
                this.floatRefused = true
                this.status.hdrReason = 'GPU refused the HDR buffer, using pseudo-HDR'
                return this.configureOutput(cw, ch, OUT_PSEUDO)
            }
        }
        this.bufMode = key
        return out
    }

    private drawFrame(frame: VideoFrame | undefined, vw: number, vh: number, wantOut: number) {
        const gl = this.gl, v = this.video
        const dpr = window.devicePixelRatio || 1
        const [cw, ch] = this.outputOverride || [Math.max(1, Math.round(v.clientWidth * dpr)), Math.max(1, Math.round(v.clientHeight * dpr))]
        const out = this.configureOutput(cw, ch, wantOut)
        const fsr = this.settings.enabled
        const rect = this.contentRect(cw, ch, vw, vh)

        let q: WebGLQuery | null = null
        if (this.timerExt && this.queries.length < 4) {
            q = gl.createQuery()
            gl.beginQuery(this.timerExt.TIME_ELAPSED_EXT, q)
        }

        gl.bindTexture(gl.TEXTURE_2D, this.srcTex)
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, (frame || v) as TexImageSource)

        // EASU only when the picture is shown larger than it is encoded
        const upscaling = fsr && (rect[2] > vw || rect[3] > vh)
        let sharpenIn = this.srcTex, sw = vw, sh = vh
        if (upscaling) {
            sw = rect[2]; sh = rect[3]
            this.easuTarget = this.target(this.easuTarget, sw, sh)
            gl.useProgram(this.easuProg.prog)
            gl.uniform4f(this.easuProg.loc.con0, vw / sw, vh / sh, 0.5 * vw / sw - 0.5, 0.5 * vh / sh - 0.5)
            this.pass(this.easuProg, this.srcTex, this.easuTarget)
            sharpenIn = this.easuTarget.tex
        } else if (this.easuTarget) {
            this.freeTarget(this.easuTarget)
            this.easuTarget = null
        }

        let presentIn = this.srcTex
        if (fsr) {
            this.rcasTarget = this.target(this.rcasTarget, sw, sh)
            const s = Math.max(0, Math.min(1, this.settings.sharpness ?? DEFAULT_SETTINGS.sharpness))
            gl.useProgram(this.rcasProg.prog)
            gl.uniform1f(this.rcasProg.loc.sharp, s)
            gl.uniform1i(this.rcasProg.loc.denoise, this.settings.denoise ? 1 : 0)
            this.pass(this.rcasProg, sharpenIn, this.rcasTarget)
            presentIn = this.rcasTarget.tex
        } else if (this.rcasTarget) {
            this.freeTarget(this.rcasTarget)
            this.rcasTarget = null
        }

        const h = this.hdr
        const local = out !== OUT_OFF && h.localContrast > 0
        if (local) this.renderBlur(vw, vh)

        gl.bindFramebuffer(gl.FRAMEBUFFER, null)
        gl.viewport(0, 0, cw, ch)
        const pp = this.presentProg
        gl.useProgram(pp.prog)
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, presentIn)
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.srcTex)
        gl.uniform1i(pp.loc.img, 0)
        gl.uniform1i(pp.loc.src, 1)
        gl.uniform4f(pp.loc.rect, rect[0], ch - rect[1] - rect[3], rect[2], rect[3])
        gl.uniform1f(pp.loc.split, fsr && this.settings.compare ? rect[0] + Math.floor(rect[2] / 2) : -1)

        // HDR stage. Game Mode HDR (OUT_GAMESCOPE) uses the native maths, with gamescope's
        // SDR white W as both the encode reference and the roll-off target.
        const gsWhite = out === OUT_GAMESCOPE ? gamescopeSdrWhite(h) : null
        this.syncSdrWhite(gsWhite)
        gl.uniform1i(pp.loc.hdrOut, out)
        gl.uniform1f(pp.loc.hdrPeak, out === OUT_PSEUDO ? h.boost : h.peak)
        gl.uniform1f(pp.loc.hdrKnee, h.knee)
        gl.uniform1f(pp.loc.hdrBlack, h.blackCrush)
        gl.uniform1f(pp.loc.hdrLocal, local ? h.localContrast : 0)
        gl.uniform1f(pp.loc.hdrVib, h.vibrance)
        gl.uniform1f(pp.loc.hdrReserve, out === OUT_PSEUDO ? h.reserve : 1)
        gl.uniform1f(pp.loc.hdrPaper, h.paperWhite)
        gl.uniform1f(pp.loc.hdrOsWhite, gsWhite ?? h.osSdrWhite)
        gl.uniform1f(pp.loc.hdrDispPeak, gsWhite ?? h.displayPeak)
        gl.uniform1i(pp.loc.hdrShowPattern, h.testPattern ? 1 : 0)
        gl.uniform2f(pp.loc.canvasSize, cw, ch)
        gl.uniform1i(pp.loc.hdrGamma22, h.gamma22 ? 1 : 0)
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, local ? this.blur.tex : null)
        gl.uniform1i(pp.loc.hdrBlur, 2)
        if (local) {
            const lod = Math.min(this.blur.levels - 1, Math.max(0, Math.log2(vh / 48)))
            const l = Math.floor(lod)
            gl.uniform1f(pp.loc.hdrBlurLod, lod)
            gl.uniform2f(pp.loc.hdrBlurTexel, 1 / Math.max(1, vw >> l), 1 / Math.max(1, vh >> l))
        }
        this.draw()
        for (let u = 2; u >= 0; u--) {
            gl.activeTexture(gl.TEXTURE0 + u); gl.bindTexture(gl.TEXTURE_2D, null)
        }

        if (q) {
            gl.endQuery(this.timerExt.TIME_ELAPSED_EXT)
            this.queries.push(q)
        }
        this.pollQueries()

        this.canvas.style.display = 'block'
        this.frames++
        const now = performance.now()
        if (now - this.fpsT0 >= 1000) {
            this.status.fps = Math.round(this.frames * 1000 / (now - this.fpsT0))
            this.frames = 0; this.fpsT0 = now
        }
        this.status.active = fsr
        this.status.hdrOut = out
        this.status.upscaling = upscaling
        this.status.inSize = [vw, vh]
        this.status.outSize = [rect[2], rect[3]]
        this.emit()
    }

    private pollQueries() {
        const gl = this.gl
        if (!this.timerExt) return
        while (this.queries.length) {
            const q = this.queries[0]
            if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break
            this.queries.shift()
            if (!gl.getParameter(this.timerExt.GPU_DISJOINT_EXT)) {
                const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6
                this.status.gpuMs = this.status.gpuMs === null ? ms : this.status.gpuMs * 0.9 + ms * 0.1
            }
            gl.deleteQuery(q)
        }
    }

    private lastEmit = 0
    private emit(force = false) {
        const now = performance.now()
        upscalerProbe.active = this.canvas.style.display !== 'none'
        upscalerProbe.gpuMs = this.status.gpuMs
        if (this.onStatus && (force || now - this.lastEmit > 500)) {
            this.lastEmit = now
            this.onStatus({ ...this.status })
        }
    }
}
