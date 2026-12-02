# Frame pacing: VSync, smoothing buffer, VA-API, and a frame-time overlay

Branch: `feat/frame-pacing` (on top of `feat/glsl-upscaler`)

## The problem

Frame times while streaming were uneven. On the Flatpak build the longest gap between two frames ranged from 33 ms to 70 ms. At 60 fps a frame is due every 16.7 ms, so that means 2 to 4 frames in a row never showed up.

## Gaps of 33-70 ms are stalls, not VSync

There are two different kinds of uneven frame times:

| Symptom | Gap size | Cause | VSync/VRR helps? |
|---|---|---|---|
| Judder | 1 refresh (e.g. 13.9 / 20.8 ms on 144 Hz) | display refresh isn't a multiple of the stream fps | VRR (G-Sync/FreeSync) yes, VSync no |
| Stalls | 2+ frames (33-70 ms) | a frame got stuck: network, decoder, or the app's main thread | no |

The 33-70 ms gaps are stalls. A VSync toggle alone can't fix them, so this branch also measures where each stall comes from.

## What's in this branch

### Frame times overlay (stopwatch button on the stream bar)

- A graph of the last 240 frame-to-screen intervals, colored by how far each is from the frame budget, with network arrival overlaid as a line.
- Stream fps, on-screen fps, display Hz, mean ± std dev, worst 1 %, max.
- **Stall attribution:** every gap over 2× the budget is assigned to one of:
  - **net**: the frame itself arrived late (`receiveTime` gap from `requestVideoFrameCallback`)
  - **app**: it arrived on time but a long task blocked the main thread (`PerformanceObserver('longtask')`)
  - **decode**: it arrived on time and nothing blocked the page, so the decoder or compositor was late
- **Decoder:** `decoderImplementation` and `powerEfficientDecoder` from WebRTC stats, i.e. whether video is decoded on the GPU or the CPU.
- A list of likely causes in plain text, worst first.

It only measures while it's open.

### Settings › Video › Frame pacing

- **VSync** (default on). Off adds `--disable-gpu-vsync --disable-frame-rate-limit`, so frames are presented when ready. With a G-Sync/FreeSync display in fullscreen, the refresh then follows the stream. Without VRR, off only adds tearing. Needs a restart, and the toggle offers one.
- **Smoothing buffer** (Off/16/33/50/100 ms). Sets `RTCRtpReceiver.jitterBufferTarget` on the video and audio receivers (audio too, so lip sync holds). It evens out frames that arrive unevenly over the network, at exactly that much added latency. Applied live.
- **Hardware video decoding (VA-API)** (Linux only, default off). Adds `--enable-features=AcceleratedVideoDecodeLinuxGL,AcceleratedVideoDecodeLinuxZeroCopyGL,VaapiVideoDecoder`. Chromium decodes in software on Linux without these flags, and the Flatpak never set them (the old `VaapiVideoDecoder` line in `application.ts` is commented out). It's off by default because some driver stacks give a black or corrupt picture. Needs a restart.

### Fixes for frame-time spikes

- The debug panel's stats loop called `getStats()` 30 times a second and rebuilt three 1200-entry arrays plus two uPlot charts each time, **even while the panel was hidden**. That was steady main-thread work during every stream. It now skips when the panel is closed.
- The upscaler canvas was created with `desynchronized: true`, which presents it outside the compositor's vsync, so it could tear and drift against the page. It now follows the VSync setting (desynchronized only when VSync is off).

## Likely cause on the Flatpak

Software decoding is the prime suspect: no VA-API flags, and gaps of 2-4 frames. To confirm, open the overlay during a stream:

- **Decoder** says *software* and stalls are counted under **decode** → turn on VA-API and restart.
- Stalls are under **net** → raise the smoothing buffer, or use a wired connection.
- Stalls are under **app** → something on the page is blocking. Check whether the debug panel is open.

## Not verified

- Not run on Linux/Flatpak or against a live stream from this change. The diagnosis logic was checked against synthetic reports, and the renderer type-checks.
- The VA-API feature names are the ones current Chromium uses on Linux. Whether they work depends on the GPU driver inside the Flatpak (the manifest ships patched Mesa in `/app/extralib`).
- The Flatpak only has `--socket=fallback-x11`, so on a Wayland desktop it runs through XWayland. That can add its own presentation hiccups, and VRR under XWayland depends on the compositor.
