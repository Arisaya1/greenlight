# HDR output (native and pseudo) in the stream view

Branch: `ccr-5c016bbd-0etx9t`

## What it does

The gamebar has a new **HDR** button next to **Upscale**. It opens a panel with four modes:

- **Off**: stock Greenlight.
- **Auto**: real HDR output when the display is in HDR mode, pseudo-HDR when it isn't. This is the one to use.
- **Native**: always outputs real HDR, even if the display says it's SDR (highlights then clip).
- **Pseudo**: the HDR look on an SDR screen, for OLEDs, the Steam Deck in Game Mode, or any display that isn't in HDR mode.

There are presets (Natural, Balanced, Vivid) and sliders: peak brightness (native) or highlight boost (pseudo), local contrast and vibrance. Under **Advanced** you'll find highlight start, black crush, brightness reserve (pseudo), the shadow curve (gamma 2.2 or sRGB), and the native signal: scRGB, or HDR10 PQ with a paper-white slider. Double-click any slider to reset it. Settings are saved in localStorage (`greenlight.hdr`).

On Linux there's one more checkbox, **Native HDR on Linux (Wayland)**, which takes effect after a restart. You can also start the app with `--native-hdr` (or `--no-native-hdr`).

## Calibrating it

The **Calibration** section at the bottom of the panel is for getting an accurate picture on your own screen:

- **Show test pattern** replaces the stream with a calibration pattern, with labels and step-by-step instructions in the panel. Go fullscreen first.
  - **Peak row** (native): tiles at 400–10000 nits, each with an inner square on a 10000-nit surround. The square stays visible only while your display can show its level. Set **Display peak** to the brightest tile where you can still see the square, the same idea as the Windows HDR Calibration app.
  - **Near-white row** (pseudo): 86–100% steps after processing. If the squares near 100% vanish, lower **Highlight boost**.
  - **Near-black row**: 0–10% steps after processing. Raise **Black crush** until 0% is fully black but 2% is still visible.
  - **Grey ramp**: should be smooth, with no bands and no flat ends.
- **Display peak (nits)**: highlights roll off smoothly into this level, so nothing clips. Below 75% of it the picture is untouched.
- **Paper white (nits)**: the brightness of normal, SDR-level content, now for both signals. 203 is the BT.2408 reference; 100–150 suits a dark room.
- **Windows SDR white (nits)** (scRGB only): enter the value of Windows' "SDR content brightness" slider (80 nits + 4 per step). This lets the scRGB output hit exact nits as well.
- **Reference** preset: the closest to the source. Modest highlight expansion only, with no local contrast, vibrance or black crush.
- **Reset to defaults** restores everything except the mode.

## What "HDR" means for an xCloud stream

xCloud and xHome send an 8-bit SDR (BT.709) video stream. There's no HDR signal in it to pass through. So this does what Windows AutoHDR and NVIDIA RTX HDR do: inverse tone mapping. It takes the SDR picture and expands it into HDR, mostly by sending the brightest parts (sky, lights, explosions, specular highlights) above SDR white.

## Native HDR: real HDR output

Chromium 150 (Electron 43) can draw a WebGL canvas in HDR when the Blink feature `CanvasHDR` is on. The app now enables it for its windows (`create-window.ts`). The video pipeline from the upscaler (`lib/upscaler/upscaler.ts`) then:

1. Creates its WebGL2 context with `alpha: true`. Chromium only gives an `RGBA16F` drawing buffer to a context with alpha. Alpha is always written as 1.
2. Calls `gl.drawingBufferStorage(gl.RGBA16F, w, h)` and `canvas.configureHighDynamicRange({ mode: 'extended' })`.
3. Writes either:
   - **scRGB**: extended sRGB, where 1.0 is the OS's SDR white (on Windows, the "SDR content brightness" slider). A highlight at 4.0 is 4× brighter than SDR white. Negative values carry colours outside sRGB, so vibrance can use a wide-gamut panel.
   - **HDR10 PQ**: `drawingBufferColorSpace = 'rec2100-pq'`, BT.2020 primaries, absolute nits. Paper white defaults to 203 nits (BT.2408). Peak brightness is shown in nits.

If the driver refuses the float buffer, the pipeline notices, logs it, and stays on pseudo-HDR instead of retrying every frame.

**Windows:** turn on "Use HDR" in Display settings, then pick Auto. The panel status shows "Native HDR · scRGB — display is in HDR mode".

**Linux (Bazzite, Steam Deck desktop mode):** HDR has to reach the compositor over Wayland with the `wp_color_management_v1` protocol. KDE Plasma 6 supports it, and Chromium 150 has a client for it (`WaylandWpColorManagerV1`). With the Linux checkbox on (or `--native-hdr`), and a Wayland socket present, the app starts with `--ozone-platform=wayland --enable-features=WaylandWpColorManagerV1`. Turn on HDR in KDE's display settings and pick Auto. Without a Wayland socket it logs that and stays on X11.

The Flatpak manifest now grants `--socket=wayland` for this. To keep everyone else exactly where they were, the Flatpak launcher (`run.sh`) passes `--ozone-platform=x11` unless the option is on (and never in Game Mode, where `XDG_CURRENT_DESKTOP=gamescope`). This has to happen in the launcher: Electron picks the display backend before the app's JavaScript runs, so `app.commandLine.appendSwitch('ozone-platform', …)` only reaches the child processes. The browser process then lands on Wayland while the GPU process uses X11, and no window appears. That's also why the manifest uses `--socket=x11` rather than `--socket=fallback-x11`: next to a Wayland socket, `fallback-x11` withholds X11 on Wayland sessions, which would leave the forced X11 backend with no display.

**Steam Game Mode (gamescope, Bazzite handhelds, Steam Deck): Game Mode HDR.** Greenlight runs on Xwayland there, and Chromium can't present the HDR10 Vulkan swapchain that Proton games use to put HDR content on screen. But it doesn't need to. When HDR is on in Steam › Settings › Display (Steam Deck OLED, HDR TVs), gamescope drives the panel in HDR10 the whole time and composites SDR windows into it: an SDR value `v` is shown at `pow(v, 2.2) × W` nits, where `W` is gamescope's SDR content brightness (`GAMESCOPE_SDR_ON_HDR_CONTENT_BRIGHTNESS` on the Xwayland root window, 203 nits by default).

So Greenlight raises `W` while the stream is on and encodes the picture against it:

- `W` = the brightest highlight (Highlight peak × Paper white), capped by Display peak. With the defaults (203 × 4) that's 812 nits.
- Each pixel is worked out in absolute nits exactly like native HDR (paper white, highlight expansion, roll-off into `W`), then written as `pow(nits / W, 1/2.2)`. Normal content lands at paper white, and highlights really reach `W`.
- The 8-bit window loses about one bit for normal content at 4× headroom (137 codes up to paper white instead of 256). The shader adds ±½ LSB of interleaved-gradient-noise dither, which keeps 0 at 0 and 1 at 255 and hides the banding.
- `main/gamescope.ts` is a tiny X11 client (no dependencies): it polls `GAMESCOPE_HDR_OUTPUT_FEEDBACK` (is gamescope's output HDR right now) and `GAMESCOPE_DISPLAY_SUPPORTS_HDR`, sets `W`, and puts back the value that was there before: it looks on the other Xwayland roots first (Steam sets its own value on its display), then gamescope's `--hdr-sdr-content-nits`, then 203. It restores when you leave the stream, switch HDR off, close the pipeline, or quit.
- Auto (and forced Native) pick Game Mode HDR when gamescope's output is HDR, and pseudo-HDR when it isn't. Turning HDR on or off in Steam switches within about a second.
- Highlight peak, Display peak and Paper white work as in native HDR. The calibration pattern's peak row works too: tiles above `W` clip by design, so set Display peak to 1000 first, then lower it to the brightest tile whose square you can still see.

Side effect: gamescope's SDR content brightness is global, so the Steam overlay and Quick Access menu are as bright as `W` while a stream is on. Lower Display peak if that bothers you.

Why not gamescope's own inverse tone mapping? gamescope has `--hdr-itm-enabled` and a `GAMESCOPE_HDR_ITM_ENABLE` atom for exactly this, but since gamescope 3.12 the flag never reaches the shader (no call passes `itm_enable` to `pipeline()`; [gamescope issue 2569](https://github.com/ValveSoftware/gamescope/issues/2569)), so it does nothing. That's also why people on Reddit and in gamescope issues report ITM "not working".

On SDR panels (MSI Claw, Steam Deck LCD), or with HDR off in Steam, there is no headroom to use, so Auto stays on pseudo-HDR.

**Display peak** now shows whether it's limiting anything ("not limiting" when the brightest highlight, Highlight peak × Paper white, is below 75% of it), and **Use full display peak** sets Highlight peak so the brightest highlight lands exactly on the display peak, like the peak-brightness setting in a game's HDR menu.

**Feature switches:** `--enable-features` is a single Chromium switch, and a second `appendSwitch('enable-features', …)` replaces the first. The VA-API option used to wipe out the Wayland colour-management feature (and the Flatpak launcher's own `--enable-features`). All features are now merged into one value (`applyEnableFeatures()`).

## Pseudo-HDR: as close as an SDR screen allows

An SDR signal can't go brighter than white, so pseudo-HDR spends that range differently:

- **Highlight expansion with a soft shoulder.** It's the same expansion as native, then rolled back into 0..1 with a curve that has slope 1 where it starts and lands the brightest value exactly on white. Highlights end up brighter and punchier without clipping early (in the tests, 240 maps to 250, not 255).
- **Brightness reserve** (optional, Advanced). This darkens everything except the highlights by the factor you set. With the panel brightness raised to match, mid-tones look the same as before, and highlights get real extra brightness. This is the closest an SDR signal gets to real HDR headroom, and it works best on OLEDs.
- **Black crush** pulls near-black (video compression noise) to true black, so OLED pixels can switch off.
- **Gamma 2.2 shadows** decode the stream with a 2.2 curve instead of piecewise sRGB. That matches how games are mastered and avoids the washed-out shadows Windows AutoHDR is known for.
- **Local contrast** pushes each pixel's luma away from a blurred version of its surroundings (a mip of the luma plane about 48 texels tall, so the "surroundings" scale with the stream resolution), which adds depth.
- **Vibrance** boosts muted colours more than already-saturated ones.

With neutral settings, pseudo mode is an exact pass-through (0/255 error in the tests).

## How it works

`lib/hdr/hdr.ts` holds the settings, display detection (`matchMedia('(dynamic-range: high)')`, re-checked when it changes) and the GLSL. The GLSL runs at the end of the upscaler's present pass. The order is:

1. Black crush and local contrast in the gamma domain.
2. Decode to linear (gamma 2.2 or sRGB).
3. Vibrance.
4. Highlight expansion: a gain that rises from 1 at the "highlight start" knee to the peak at full brightness. It's weighted by the brightest channel, so saturated lights count too.
5. Encode: extended sRGB, PQ, or (pseudo) a shoulder plus the same SDR curve it was decoded with.

The upscaler (AMD FSR 1, see `fsr-upscaler.md`) and HDR are independent. Either one alone draws the canvas. With both on, FSR (EASU + RCAS) runs first and HDR is applied when the picture is placed on screen, so the FSR **Compare** split shows HDR on both halves. With the frame pacer on, it hands each frame to the pipeline whenever FSR or HDR is active. Ownership of the pipeline moved into `components/ui/usevideopipeline.ts`, shared by both panels. Switching between a mode that may go native and one that can't recreates the WebGL context, because `alpha` is fixed when the context is created. Everything else is a uniform change.

## How I checked it

`yarn desktop test:hdr` (`tests/hdr/`) bundles the real pipeline and runs it in Electron with SwiftShader, then reads back the drawn pixels. It runs in CI too. 48 checks, including:

- Off hides the canvas. Pseudo with neutral settings is identical to the input, with both decode curves.
- Pseudo defaults: monotonic grey ramp, black stays 0, white stays 255, highlights lifted (220 → 232), mid-tones within 2/255, no early clipping.
- Brightness reserve 1.5: linear mid-tones scaled by 1/1.5 (0.1450 vs 0.1463 expected), white still 255.
- Native scRGB: the drawing buffer really is `RGBA16F`, white reads back at 1.8252 (sRGB-encoded 4.0, expected 1.8248), mid-grey matches the gamma-2.2 decode exactly, and vibrance produces negative (wide-gamut) values.
- Native PQ: the colour space really is `rec2100-pq`, white = PQ(812 nits) (0.7290 vs 0.7291), mid-grey at 203-nit paper white matches.
- Auto on an SDR display falls back to pseudo and the buffer goes back to `RGBA8`. Switching native → pseudo → off → native on one context works, with no warnings.
- Local contrast raises edge contrast on a 720p frame (140 → 156 at 80%) and leaves flat areas alone.
- FSR together with native HDR runs both. FSR alone still works, and at 1:1 with no sharpening it matches the input exactly (0/255).
- The frame pacer gets its frames drawn by the pipeline for HDR only, FSR only, and both, and gets them back when both are off.
- Calibration: with a 10× peak on an 800-nit display, the brightest highlight lands exactly on 800 nits (PQ 0.7275), still monotonic, with mid-tones untouched. scRGB with 160-nit paper white on a 320-nit OS white gives exactly 0.5 linear. The pattern's peak tiles read back as raw 400 / 1000 / 10000 nits, and the near-black steps rise from true 0.

I also mounted the real HDR and Upscale panels on a live `<video>` (canvas `captureStream`) in Electron, clicked through every mode, preset and toggle, reloaded to check persistence, and confirmed the Linux checkbox saves the app setting. Then I launched the built app and confirmed its window exposes `configureHighDynamicRange`, and that `--native-hdr` without a Wayland socket stays on X11.

## What I couldn't check here

This was built in a headless Linux container with no HDR display. Everything up to the canvas is verified: the float buffer, the values in it, the PQ colour space, the extended mode call. What I couldn't see is the last step, the OS compositor actually lighting the panel up. That needs a check on a real HDR screen on Windows and on KDE Plasma. The Wayland path is also untested against a live compositor. If it misbehaves, untick the option or start with `--no-native-hdr`.

## Limits

- Auto picks native from `(dynamic-range: high)`. Chromium doesn't expose the display's real peak to pages, so "peak brightness" is what you ask for, and the display or OS clips above its own maximum.
- Like AutoHDR, bright HUD elements get expanded too. Raise **Highlight start** if the HUD looks too bright.
- Local contrast at high strength can halo around hard edges (the horizon at Vivid). Balanced keeps it subtle.
