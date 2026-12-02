# AMD FSR 1 upscaler in the stream view

Branch: `feat/fsr-upscaler` (replaces the mpv CNN shaders from `feat/glsl-upscaler`)

## What it does

The gamebar's **Upscale** button opens a small panel:

- **Off / AMD FSR 1**
- **Sharpness**, 0-100%: how hard RCAS sharpens. 100% is AMD's maximum (0 stops), 50% is 1 stop, 0% doesn't sharpen. The default is 60%. Double-click resets it.
- **Don't sharpen noise**: RCAS's own noise guard. It sharpens less where the picture is grainy or blocky, so compression artefacts don't get amplified. On by default.
- **Compare**: split screen, with the plain video on the left and FSR on the right and a white line between them.
- **Show stats overlay**: mode (sharpen only, or upscale + sharpen), input/output size, fps and GPU ms per frame.

Settings are saved in localStorage (`greenlight.upscaler.fsr`). The old `greenlight.upscaler` key from the CNN shaders is removed on load.

## Why it replaced FSRCNNX / ArtCNN

- **The usual case has nothing to upscale.** xCloud sends 1920x1080, and most people watch it on a 1080p screen. FSRCNNX and ArtCNN are x2 upscalers. At 1:1 they either stayed idle (the `WHEN` rule) or doubled the frame only for it to be scaled straight back down.
- **They fix the wrong problem.** The CNNs are trained to undo clean bicubic downscaling. A game stream is soft because of H.264 at limited bitrate, so pushing them mostly sharpened the compression artefacts.
- **They were far too heavy for WebGL2.** With no compute shaders, ArtCNN ran as many MRT fragment passes on half-float targets: 24-38 ms per 1080p frame on a GTX 1070, so never 60 fps.

FSR 1 is built for exactly this: an edge-adaptive upscaler plus a sharpener that limits itself per pixel, written for plain fragment shaders.

## How it works

`lib/upscaler/upscaler.ts`, with both passes ported from `ffx_fsr1.h` (MIT, AMD):

1. A `<canvas>` sits over the video with `pointer-events: none`, as before. Each frame (from the frame pacer, or `requestVideoFrameCallback` without it) is uploaded to an RGBA8 texture.
2. **EASU** runs only when the video is shown larger than it is encoded (for example a 720p stream in a 1080p window, or 1080p on a 1440p screen). It works at the output size of the letterbox rect. It's a 12-tap, edge-direction-aware Lanczos-like kernel, clamped to the nearest 2x2 so it can't ring.
3. **RCAS** always runs: at the output size after EASU, or at the stream's own size otherwise. It uses 5 taps, and its strength is capped per pixel so it can't clip.
4. A present pass places the result in the `object-fit` rect (so stretch/zoom still work), draws the optional compare split, and flips to screen order.

Everything is RGB (not luma-only) and runs in three short passes with RGBA8 targets, so float render targets are no longer needed. The mpv shader translator (`mpvshader.ts`) and the `.glsl` files are gone.

## How I checked it

A test page ran the real `Upscaler` class on still images in Chromium (ANGLE/D3D11, GTX 1070):

| Check | Result |
|---|---|
| 1:1, sharpness 0 | Output matches the input within 1/255 (decode rounding) |
| Flat colour, 640x360 to 1920x1080 at max sharpness | Exactly flat (0 difference) |
| Linear ramp, 2x, no sharpening | Stays monotonic, within 0.25/255 of linear |
| Hard diagonal edge, 2x | 1 transition pixel per row vs 2 for bilinear, no overshoot past the two flat levels |
| 720p JPEG (q 0.5) of the Xbox background shown at 1080p | Visibly crisper logo and button lettering than bilinear, with no halos or shift |

## Cost on a GTX 1070

Per frame, measured over 300 frames with the upload excluded (that's a GPU-to-GPU copy for video frames):

| Stream into window | Mode | ms/frame |
|---|---|---|
| 1080p into 1080p | RCAS only | 0.42 |
| 720p into 1080p | EASU + RCAS | 0.82 |
| 1080p into 1440p | EASU + RCAS | 1.26 |
| 1080p into 4K | EASU + RCAS | 2.52 |

For comparison, the CNN shaders took 24-38 ms on a 1080p stream.

## Limits

- The canvas redraws when a new video frame arrives, so it can trail the raw video by about a frame while on. With it off, nothing changes from stock Greenlight.
- FSR 1 is spatial only. It can't bring back texture detail the encoder threw away. It makes edges and the detail that's left crisper.
