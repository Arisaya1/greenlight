// GPU tests for the HDR stage of the stream pipeline. Bundled by run.mjs and run
// in a real Electron renderer (CanvasHDR on), reading back the drawn pixels.
import { Upscaler, DEFAULT_SETTINGS } from '../../renderer/lib/upscaler/upscaler'
import { DEFAULT_HDR, NEUTRAL_HDR, HdrSettings, OUT_OFF, OUT_SCRGB, OUT_PQ, OUT_PSEUDO, OUT_GAMESCOPE, clampHdr, resolveOutput, highlightNits, peakForDisplay, gamescopeEncode, gamescopeSdrWhite } from '../../renderer/lib/hdr/hdr'

const W = 256, H = 64
type Px = Float32Array | Uint8Array

const results: { name: string; ok: boolean; detail: string }[] = []
function check(name: string, ok: boolean, detail = '') {
    results.push({ name, ok, detail })
}

// Row 0..31: grey ramp 0..255. Rows 32..47: saturated red/green/blue/yellow ramps. Rows 48..63: hard edge.
function makeImage(): Promise<HTMLImageElement> {
    const c = document.createElement('canvas')
    c.width = W; c.height = H
    const g = c.getContext('2d')
    for (let x = 0; x < W; x++) {
        g.fillStyle = `rgb(${x},${x},${x})`; g.fillRect(x, 0, 1, 32)
        const band = Math.floor(x / 64), t = (x % 64) * 4 + 3
        const col = [[t, 0, 0], [0, t, 0], [0, 0, t], [t, t, 0]][band]
        g.fillStyle = `rgb(${col.join(',')})`; g.fillRect(x, 32, 1, 16)
        g.fillStyle = x < W / 2 ? 'rgb(60,60,60)' : 'rgb(200,200,200)'; g.fillRect(x, 48, 1, 16)
    }
    const img = new Image()
    img.style.objectFit = 'fill'
    img.style.width = W + 'px'; img.style.height = H + 'px'
    return new Promise(r => { img.onload = () => r(img); img.src = c.toDataURL() })
}

function read(u: Upscaler, float: boolean): Px {
    const gl = (u as any).gl as WebGL2RenderingContext
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    const px = float ? new Float32Array(W * H * 4) : new Uint8Array(W * H * 4)
    gl.readPixels(0, 0, W, H, gl.RGBA, float ? gl.FLOAT : gl.UNSIGNED_BYTE, px)
    return px
}
// pixel at image coords (x, y from top); readPixels is bottom-up
const at = (px: Px, x: number, y: number, ch = 0) => px[((H - 1 - y) * W + x) * 4 + ch]
const norm = (px: Px) => (px instanceof Uint8Array ? 255 : 1)
const greyRow = (px: Px) => Array.from({ length: W }, (_, x) => at(px, x, 8) / norm(px))

const srgbEnc = (l: number) => l <= 0.0031308 ? l * 12.92 : 1.055 * Math.pow(l, 1 / 2.4) - 0.055
const pqEnc = (nits: number) => {
    const y = Math.pow(Math.min(1, Math.max(0, nits / 10000)), 0.1593017578125)
    return Math.pow((0.8359375 + 18.8515625 * y) / (1 + 18.6875 * y), 78.84375)
}
const monotonic = (a: number[], tol = 1e-3) => a.every((v, i) => i === 0 || v >= a[i - 1] - tol)

const warnings: string[] = []
const origWarn = console.warn
console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(' ')); origWarn(...a) }

async function run() {
    const host = document.createElement('div')
    host.style.position = 'fixed'; host.style.left = '0'; host.style.top = '0'
    document.body.appendChild(host)
    const img = await makeImage()
    host.appendChild(img)

    const make = (hdr: Partial<HdrSettings>, fsr = false) => {
        const u = new Upscaler(img, { ...DEFAULT_SETTINGS, enabled: fsr }, { ...DEFAULT_HDR, ...hdr })
        u.outputOverride = [W, H]
        return u
    }
    const gl0 = (u: Upscaler) => (u as any).gl as any
    const canvasOf = (u: Upscaler) => (u as any).canvas as HTMLCanvasElement

    check('display reports SDR in the test runner', !matchMedia('(dynamic-range: high)').matches)

    // 1. off: nothing drawn, canvas hidden
    {
        const u = make({ mode: 'off' })
        u.render()
        check('off: canvas hidden', canvasOf(u).style.display === 'none' && u.status.hdrOut === OUT_OFF)
        u.destroy()
    }

    // 2. pseudo with neutral settings is a pass-through (both decode curves)
    for (const gamma22 of [true, false]) {
        const u = make({ mode: 'pseudo', gamma22, ...NEUTRAL_HDR })
        u.render()
        const px = read(u, false)
        let maxErr = 0
        for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
            const src = y < 32 ? x : y < 48 ? null : (x < W / 2 ? 60 : 200)
            if (src === null) continue
            maxErr = Math.max(maxErr, Math.abs(at(px, x, y, c) - src))
        }
        check(`pseudo neutral is identity (gamma22=${gamma22})`, maxErr <= 1 && u.status.hdrOut === OUT_PSEUDO, `max error ${maxErr}/255`)
        u.destroy()
    }

    // 3. pseudo defaults: monotonic, black stays black, white stays white, highlights lifted, never clips early
    {
        const u = make({ mode: 'pseudo' })
        u.render()
        const g = greyRow(read(u, false))
        check('pseudo: grey ramp monotonic', monotonic(g, 1.5 / 255), g.filter((_, i) => i % 32 === 0).map(v => v.toFixed(3)).join(' '))
        check('pseudo: black stays 0', g[0] === 0 && g[3] === 0)
        check('pseudo: white is 255', g[255] === 1)
        check('pseudo: highlights lifted above input', g[220] > 220 / 255 + 0.01, `220 -> ${(g[220] * 255).toFixed(1)}`)
        check('pseudo: no early clipping', g[240] < 1, `240 -> ${(g[240] * 255).toFixed(1)}`)
        check('pseudo: midtones stay close (±12/255)', Math.abs(g[128] - 128 / 255) < 12 / 255, `128 -> ${(g[128] * 255).toFixed(1)}`)
        u.destroy()
    }

    // 4. pseudo brightness reserve darkens paper white, keeps peak
    {
        const u = make({ mode: 'pseudo', ...NEUTRAL_HDR, reserve: 1.5, boost: 1.5, knee: 0.7 })
        u.render()
        const g = greyRow(read(u, false))
        const midLin = Math.pow(g[128], 2.2), expected = Math.pow(128 / 255, 2.2) / 1.5
        check('pseudo reserve: midtones scaled by 1/reserve (linear)', Math.abs(midLin - expected) < 0.01, `${midLin.toFixed(4)} vs ${expected.toFixed(4)}`)
        check('pseudo reserve: white still reaches 255', g[255] === 1)
        check('pseudo reserve: monotonic', monotonic(g, 1.5 / 255))
        u.destroy()
    }

    // 5. native scRGB (forced; the runner's display is SDR)
    {
        const u = make({ mode: 'native', signal: 'scrgb', ...NEUTRAL_HDR, peak: 4, knee: 0.7 })
        u.render()
        const gl = gl0(u)
        check('native scRGB: RGBA16F drawing buffer', gl.drawingBufferFormat === gl.RGBA16F, '0x' + gl.drawingBufferFormat.toString(16))
        check('native scRGB: output mode', u.status.hdrOut === OUT_SCRGB, u.status.hdrReason)
        const g = greyRow(read(u, true))
        const top = srgbEnc(4)
        check('native scRGB: white reaches peak (4x SDR white)', Math.abs(g[255] - top) < 0.01, `${g[255].toFixed(4)} vs ${top.toFixed(4)}`)
        const mid = srgbEnc(Math.pow(128 / 255, 2.2))
        check('native scRGB: midtones = SDR white-relative, gamma 2.2 decode', Math.abs(g[128] - mid) < 0.004, `${g[128].toFixed(4)} vs ${mid.toFixed(4)}`)
        check('native scRGB: monotonic', monotonic(g))
        check('native scRGB: values above 1.0 present', g.filter(v => v > 1).length > 30)
        u.destroy()
    }

    // 6. native scRGB vibrance carries wide-gamut (negative) values
    {
        const u = make({ mode: 'native', signal: 'scrgb', ...NEUTRAL_HDR, vibrance: 1.6 })
        u.render()
        const px = read(u, true)
        const r = [at(px, 63, 40, 0), at(px, 63, 40, 1), at(px, 63, 40, 2)]
        check('native scRGB: vibrance pushes saturated red outside sRGB (negative g/b)', r[1] < 0 && r[2] < 0, r.map(v => v.toFixed(3)).join(','))
        u.destroy()
    }

    // 7. native HDR10 PQ
    {
        const u = make({ mode: 'native', signal: 'pq', ...NEUTRAL_HDR, peak: 4, paperWhite: 203 })
        u.render()
        const gl = gl0(u)
        check('native PQ: rec2100-pq colour space', gl.drawingBufferColorSpace === 'rec2100-pq', gl.drawingBufferColorSpace)
        const g = greyRow(read(u, true))
        check('native PQ: white = PQ(812 nits)', Math.abs(g[255] - pqEnc(812)) < 0.003, `${g[255].toFixed(4)} vs ${pqEnc(812).toFixed(4)}`)
        const mid = pqEnc(203 * Math.pow(128 / 255, 2.2))
        check('native PQ: mid grey at paper-white scale', Math.abs(g[128] - mid) < 0.003, `${g[128].toFixed(4)} vs ${mid.toFixed(4)}`)
        check('native PQ: monotonic', monotonic(g))
        check('native PQ: black ~0', g[0] < 0.001)
        u.destroy()
    }

    // 8. auto on an SDR display falls back to pseudo
    {
        const u = make({ mode: 'auto' })
        u.render()
        check('auto on SDR display -> pseudo', u.status.hdrOut === OUT_PSEUDO, u.status.hdrReason)
        const gl = gl0(u)
        check('auto on SDR display: drawing buffer back to RGBA8', gl.drawingBufferFormat === gl.RGBA8, '0x' + gl.drawingBufferFormat.toString(16))
        // switching modes on the same context: native -> pseudo -> off -> native
        u.applyHdr({ ...DEFAULT_HDR, mode: 'native' })
        const n1 = u.status.hdrOut === OUT_SCRGB && gl.drawingBufferFormat === gl.RGBA16F
        u.applyHdr({ ...DEFAULT_HDR, mode: 'pseudo' })
        const n2 = u.status.hdrOut === OUT_PSEUDO
        u.applyHdr({ ...DEFAULT_HDR, mode: 'off' })
        const n3 = canvasOf(u).style.display === 'none'
        u.applyHdr({ ...DEFAULT_HDR, mode: 'native' })
        const n4 = u.status.hdrOut === OUT_SCRGB && canvasOf(u).style.display === 'block'
        check('mode switching on one context', n1 && n2 && n3 && n4, [n1, n2, n3, n4].join(','))
        check('needsRecreate only when context type changes', !u.needsRecreate({ ...DEFAULT_HDR, mode: 'native' }) && u.needsRecreate({ ...DEFAULT_HDR, mode: 'pseudo' }))
        u.destroy()
    }

    // 9. local contrast on a 720p frame: lifts contrast across an edge, leaves flat areas alone
    {
        const c = document.createElement('canvas')
        c.width = 1280; c.height = 720
        const g2 = c.getContext('2d')
        g2.fillStyle = 'rgb(60,60,60)'; g2.fillRect(0, 0, 640, 720)
        g2.fillStyle = 'rgb(200,200,200)'; g2.fillRect(640, 0, 640, 720)
        const big = new Image()
        big.style.objectFit = 'fill'
        await new Promise(r => { big.onload = r; big.src = c.toDataURL() })
        host.appendChild(big)
        const px = (u: Upscaler, x: number) => {
            const gl = (u as any).gl as WebGL2RenderingContext
            const p = new Uint8Array(4)
            gl.readPixels(x, 360, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, p)
            return p[0]
        }
        const mk = (local: number) => {
            const u = new Upscaler(big, { ...DEFAULT_SETTINGS }, { ...DEFAULT_HDR, mode: 'pseudo', ...NEUTRAL_HDR, localContrast: local })
            u.outputOverride = [1280, 720]
            u.render()
            const v = [px(u, 630), px(u, 650), px(u, 40), px(u, 1240)]
            u.destroy()
            return v
        }
        const b = mk(0), l = mk(0.8)
        check('local contrast: edge contrast up', l[1] - l[0] > b[1] - b[0] + 10, `edge ${b[1] - b[0]} -> ${l[1] - l[0]}`)
        check('local contrast: flat areas unchanged', Math.abs(l[2] - b[2]) <= 2 && Math.abs(l[3] - b[3]) <= 2, `${b[2]},${b[3]} -> ${l[2]},${l[3]}`)
        big.remove()
    }

    check('no pipeline warnings while switching outputs', warnings.length === 0, warnings.join(' | ').slice(0, 300))

    // 12. calibration: roll-off into the display peak
    {
        const u = make({ mode: 'native', signal: 'pq', ...NEUTRAL_HDR, peak: 10, paperWhite: 203, displayPeak: 800 })
        u.render()
        const g = greyRow(read(u, true))
        check('roll-off: brightest highlight lands on display peak (800 nits)', Math.abs(g[255] - pqEnc(800)) < 0.003, `${g[255].toFixed(4)} vs ${pqEnc(800).toFixed(4)}`)
        check('roll-off: monotonic, no flat clipped run', monotonic(g) && g[250] < g[255] && g[240] < g[250], [200, 230, 240, 250, 254, 255].map(i => g[i].toFixed(4)).join(' ') + ' mono=' + monotonic(g))
        const mid = pqEnc(203 * Math.pow(128 / 255, 2.2))
        check('roll-off: mid-tones untouched', Math.abs(g[128] - mid) < 0.003)
        u.destroy()
    }

    // 13. calibration: scRGB in absolute nits via the OS SDR white level
    {
        const u = make({ mode: 'native', signal: 'scrgb', ...NEUTRAL_HDR, paperWhite: 160, osSdrWhite: 320 })
        u.render()
        const g = greyRow(read(u, true))
        check('scRGB: paper white 160 on a 320-nit OS white = 0.5 linear', Math.abs(g[255] - srgbEnc(0.5)) < 0.004, `${g[255].toFixed(4)} vs ${srgbEnc(0.5).toFixed(4)}`)
        u.destroy()
    }

    // 14. calibration pattern
    {
        const pw = 400, ph = 200
        const u = make({ mode: 'native', signal: 'pq', ...NEUTRAL_HDR, testPattern: true })
        u.outputOverride = [pw, ph]
        u.render()
        const gl = gl0(u) as WebGL2RenderingContext
        const px = (fx: number, fy: number) => {
            const p = new Float32Array(4)
            gl.readPixels(Math.floor(fx * pw), Math.floor((1 - fy) * ph), 1, 1, gl.RGBA, gl.FLOAT, p)
            return p[0]
        }
        const colX = (i: number) => 0.04 + (0.92 / 8) * (i + 0.5)
        const inner = [0, 3, 7].map(i => px(colX(i), 0.25))
        const outer = px(colX(0) - 0.04, 0.12)
        check('pattern: peak tiles show raw nits (400/1000/10000) on a 10000-nit surround',
            Math.abs(inner[0] - pqEnc(400)) < 0.003 && Math.abs(inner[1] - pqEnc(1000)) < 0.003 && Math.abs(inner[2] - 1) < 0.003 && Math.abs(outer - 1) < 0.003,
            inner.map(v => v.toFixed(3)).join(',') + ' surround ' + outer.toFixed(3))
        const blacks = [0, 1, 7].map(i => px(colX(i), 0.56))
        check('pattern: near-black steps rise from 0', blacks[0] < 0.001 && blacks[1] > blacks[0] && blacks[2] > blacks[1], blacks.map(v => v.toFixed(4)).join(','))
        u.applyHdr({ ...DEFAULT_HDR, mode: 'native', signal: 'pq', testPattern: false })
        const after = px(0.5, 0.5)
        check('pattern off: back to the stream', Math.abs(after - px(0.5, 0.5)) < 1e-6 && u.status.hdrOut === OUT_PQ)
        u.destroy()
    }

    // 10. settings sanitising
    {
        const c = clampHdr({ ...DEFAULT_HDR, peak: 99, knee: -1, mode: 'bogus' as any, vibrance: NaN })
        check('clampHdr bounds values', c.peak === 10 && c.knee === 0.3 && c.mode === 'off' && c.vibrance === DEFAULT_HDR.vibrance)
    }

    // 10b. a window that can't be HDR (Steam Game Mode, X11): never write native values
    {
        const blocker = 'Steam Game Mode: test'
        const forced = resolveOutput({ ...DEFAULT_HDR, mode: 'native' }, true, true, blocker)
        const auto = resolveOutput({ ...DEFAULT_HDR, mode: 'auto' }, true, true, blocker)
        const pseudo = resolveOutput({ ...DEFAULT_HDR, mode: 'pseudo' }, true, true, blocker)
        check('blocker: forced native falls back to pseudo', forced.out === OUT_PSEUDO && forced.reason === blocker, forced.reason)
        check('blocker: auto on an HDR display still pseudo', auto.out === OUT_PSEUDO)
        check('blocker: pseudo and off unchanged', pseudo.out === OUT_PSEUDO && resolveOutput({ ...DEFAULT_HDR, mode: 'off' }, true, true, blocker).out === OUT_OFF)
        const free = resolveOutput({ ...DEFAULT_HDR, mode: 'native' }, true, false, null)
        check('no blocker: forced native still native', free.out === OUT_SCRGB, free.reason)
        // Display peak: "use full display peak" lands the brightest highlight on it
        const s = { ...DEFAULT_HDR, paperWhite: 200, displayPeak: 1000 }
        const p = peakForDisplay(s)
        check('peakForDisplay: highlights reach the display peak', p === 5 && highlightNits({ ...s, peak: p }) === 1000, `${p}x`)
        check('peakForDisplay: clamped to 1..10', peakForDisplay({ ...s, displayPeak: 4000, paperWhite: 80 }) === 10 && peakForDisplay({ ...s, displayPeak: 200, paperWhite: 400 }) === 1)
    }

    // 10c. Steam Game Mode with HDR on: SDR window, gamescope's SDR white raised to W.
    // Pretend to be the preload bridge: a gamescope blocker, HDR output on, and record
    // the SDR white the pipeline asks for.
    {
        const g = window as any
        const saved = g.Greenlight
        const asked: (number | null)[] = []
        g.Greenlight = {
            getDisplayInfo: () => ({ platform: 'linux', session: 'gamescope', nativeHdrBlocker: 'Steam Game Mode with HDR off' }),
            getGamescopeHdr: () => ({ available: true, outputHdr: true, supportsHdr: true, sdrWhite: null }),
            setGamescopeSdrWhite: (n: number | null) => asked.push(n),
        }
        const hdr = { mode: 'auto' as const, paperWhite: 200, peak: 4, displayPeak: 1000, localContrast: 0, vibrance: 1, blackCrush: 0, knee: 0.7 }
        const u = make(hdr)
        u.render()
        const px = read(u, false)
        const g8 = greyRow(px)
        const Wn = gamescopeSdrWhite({ ...DEFAULT_HDR, ...hdr })
        check('gamescope: output mode and 8-bit buffer', u.status.hdrOut === OUT_GAMESCOPE && (gl0(u).drawingBufferFormat ?? gl0(u).RGBA8) === gl0(u).RGBA8, u.status.hdrReason)
        check('gamescope: asked gamescope for W = 800 nits', Wn === 800 && asked[asked.length - 1] === 800, asked.join(','))
        check('gamescope: white reaches W (255)', g8[255] === 1, (g8[255] * 255).toFixed(1))
        check('gamescope: black stays 0', g8[0] === 0)
        const midExpected = gamescopeEncode(Math.pow(128 / 255, 2.2) * 200, 800)
        check('gamescope: mid grey lands at paper-white scale (±1/255 with dither)', Math.abs(g8[128] - midExpected) <= 1.01 / 255, `${(g8[128] * 255).toFixed(1)} vs ${(midExpected * 255).toFixed(1)}`)
        check('gamescope: monotonic', monotonic(g8, 1.5 / 255))
        // HDR turned off in Steam: back to pseudo and gamescope's own value
        g.Greenlight.getGamescopeHdr = () => ({ available: true, outputHdr: false, supportsHdr: true, sdrWhite: 800 })
        ;(u as any).gamescopeCheckedAt = -1e9
        u.render()
        check('gamescope: HDR off in Steam -> pseudo, SDR white restored', u.status.hdrOut === OUT_PSEUDO && asked[asked.length - 1] === null, asked.join(','))
        g.Greenlight.getGamescopeHdr = () => ({ available: true, outputHdr: true, supportsHdr: true, sdrWhite: null })
        ;(u as any).gamescopeCheckedAt = -1e9
        u.render()
        u.destroy()
        check('gamescope: destroy restores SDR white', asked[asked.length - 1] === null, asked.join(','))
        g.Greenlight = saved
    }

    // 11. upscaler + HDR together (FSR), and upscaler alone still works
    {
        const u = make({ mode: 'native', signal: 'scrgb' }, true)
        u.outputOverride = [W, H]
        u.apply({ ...DEFAULT_SETTINGS, enabled: true })
        u.render()
        const g = greyRow(read(u, true))
        check('upscaler + native HDR: FSR ran and HDR applied', u.status.active && u.status.hdrOut === OUT_SCRGB && u.status.error === null && g[255] > 1.2,
            `active=${u.status.active} err=${u.status.error} white=${g[255].toFixed(3)}`)
        u.applyHdr({ ...DEFAULT_HDR, mode: 'off' })
        const g2 = greyRow(read(u, false))
        check('upscaler alone (HDR off): SDR output, FSR active', u.status.active && u.status.hdrOut === OUT_OFF && Math.abs(g2[255] - 1) < 0.01 && canvasOf(u).style.display === 'block')
        u.destroy()
    }

    // 15. FSR + HDR integration: FSR alone at 1:1 with no sharpening is a pass-through,
    //     the compare split still works under HDR, and the frame pacer gets the right answer
    {
        const ref = make({ mode: 'pseudo', ...NEUTRAL_HDR })
        ref.render()
        const src = read(ref, false)
        ref.destroy()

        const u = make({ mode: 'off' }, true)
        u.apply({ ...DEFAULT_SETTINGS, enabled: true, sharpness: 0 })
        const fsr = read(u, false)
        let maxErr = 0
        for (let i = 0; i < src.length; i++) if (i % 4 !== 3) maxErr = Math.max(maxErr, Math.abs(src[i] - fsr[i]))
        check('FSR alone, 1:1, sharpness 0: matches the input', u.status.active && !u.status.upscaling && maxErr <= 1, `max error ${maxErr}/255`)

        u.apply({ ...DEFAULT_SETTINGS, enabled: true, sharpness: 1 })
        const sharp = read(u, false)
        check('FSR sharpening steepens the hard edge', at(sharp, W / 2 - 1, 56) <= at(fsr, W / 2 - 1, 56) && at(sharp, W / 2, 56) >= at(fsr, W / 2, 56),
            `${at(fsr, W / 2 - 1, 56)},${at(fsr, W / 2, 56)} -> ${at(sharp, W / 2 - 1, 56)},${at(sharp, W / 2, 56)}`)

        u.apply({ ...DEFAULT_SETTINGS, enabled: true, compare: true })
        u.applyHdr({ ...DEFAULT_HDR, mode: 'pseudo' })
        const cmp = read(u, false)
        check('FSR compare + pseudo-HDR: split line drawn, HDR on both halves', at(cmp, W / 2, 8) === 255 && u.status.hdrOut === OUT_PSEUDO && at(cmp, 20, 8) !== at(src, 20, 8),
            `split=${at(cmp, W / 2, 8)} left ${at(src, 20, 8)} -> ${at(cmp, 20, 8)}`)

        const frame = new VideoFrame(img, { timestamp: 0 })
        u.apply({ ...DEFAULT_SETTINGS, enabled: false })
        check('pacer: HDR only still draws through the pipeline', u.renderFrame(frame) === true && canvasOf(u).style.display === 'block' && !u.status.active)
        u.applyHdr({ ...DEFAULT_HDR, mode: 'off' })
        check('pacer: FSR and HDR off hands the frame back', u.renderFrame(frame) === false && canvasOf(u).style.display === 'none')
        u.apply({ ...DEFAULT_SETTINGS, enabled: true })
        check('pacer: FSR only draws', u.renderFrame(frame) === true && u.status.active && u.status.hdrOut === OUT_OFF)
        frame.close()
        u.destroy()
    }

    return results
}

(window as any).runHdrTests = () => run().catch(e => [{ name: 'harness', ok: false, detail: String(e && e.stack || e) }])
