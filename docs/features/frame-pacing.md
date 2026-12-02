# Frame pacing: even frame times, no skipped frames

Branch: `feat/frame-pacing` (merged into `feat/glsl-upscaler` for 2.5.0)

## The problem

The stream decodes at a steady 60 fps, but the screen showed ~50-55 fps, with uneven frame times and lots of skipped frames. On the Flatpak build the longest gap between frames ranged from 33 to 70 ms.

## What was actually happening

I sampled a live 1080p60 home stream per frame (240 Hz display, Windows dev build):

- Decoder: 60.0 fps, 0 frames dropped. Decoding is fine.
- **Frames reached the screen ~5 ms after they arrived from the network, nearly constant.** Chromium shows each frame the moment it's decoded, so network timing goes straight to the screen. Frames arrived 7-27 ms apart instead of 16.7 ms.
- **Skipped frames:** when two frames arrive close together, the newer replaces the older before the compositor shows it. In one 10 s sample, 26 decoded frames were never shown.
- The WebRTC jitter buffer held frames for only ~3 ms. xCloud requests zero playout delay, which puts Chromium in a "render immediately" mode. Setting `RTCRtpReceiver.jitterBufferTarget` (tested live at 10 and 25 ms) changed nothing in that mode.
- `VideoFrame.timestamp` follows the arrival time too, but `VideoFrame.metadata().rtpTimestamp` carries the console's own clock: a perfect 16/17 ms cadence.

VSync was tried first and dropped: it added latency without touching the cause.

## The fix: a frame pacer (`renderer/lib/framepacer.ts`)

1. Reads decoded frames from a clone of the stream's video track with `MediaStreamTrackProcessor`.
2. Maps each frame's RTP timestamp onto the local clock. The base is the earliest any frame has arrived over the last 3 s, adjusted slowly for clock drift.
3. Shows each frame at `its RTP time + base + delay` on a canvas over the video, in `requestAnimationFrame`. The `<video>` keeps playing underneath at opacity 0, so input, sizing and the existing code paths are unchanged.
4. The base delay covers a share of how late frames really arrive. **Auto** covers 90%, at most 40 ms. **Smooth** covers 99%, at most 100 ms.
5. **A frame later than its slot shifts the whole schedule** by its lateness. The frames after it stay evenly spaced: one held frame, no fast-forward through the queue. The schedule then plays ~2.5% fast (0.4 ms per frame) until it's back at the base delay, which isn't visible.
6. **Hiccups:** if it's carrying more extra delay than 100 ms (Auto) or 150 ms (Smooth) with a backlog queued, it skips the backlog a frame at a time instead of replaying the whole stall late.
7. Otherwise it never skips a frame.

A "Low latency" mode covering 75% was tried and removed: with the schedule shift, late frames push the delay up anyway, so it measured ~12 ms added against Auto's ~8.5 ms.

With the upscaler on, the pacer hands each frame to the upscaler (`pacerBridge`) at its scheduled time, so upscaled output is paced too.

### Measured (live stream, 12 s per mode, 240 Hz display)

| | Off (stock) | Auto | Smooth |
|---|---|---|---|
| On screen | 58.6 fps | 60 fps | 60 fps |
| Frame time | 17.1 ± 6.9 ms | 16.7 ± 2.2 ms | 16.7 ± 1.9 ms |
| Max gap | 58 ms | 29 ms | 21 ms |
| Held frames (> 25 ms) | 63 | ~1/s | 0 |
| Fast-forward blips (< 10 ms) | 88 | 0 | 0 |
| Skipped | 16 | 0 | 0 |
| Added latency | – | ~8.5 ms | ~24 ms |

"Added latency" is the pacing delay minus the median frame's lateness, i.e. the average extra wait compared to Off.

### Where the jitter comes from

Recorded alongside per-frame lateness: 5 ms RTT, 0 packets lost, 8 NACKs in 20 s, 13.6 Mbps, 3 ms frame assembly, 0.3 ms decode. Late frames (10 % arrive 28+ ms late) don't line up with loss, retransmits, keyframes or frame size. That points at Wi-Fi airtime/power saving or the console's capture/encode timing, not bandwidth. Pacing trades a few ms of latency for evenness, and a wired connection is what reduces the jitter itself.

## Other changes

- **Frame times overlay** (stopwatch on the stream bar): a frame-time graph with network arrival overlaid. Stats: on-screen fps, mean ± std, worst 1 %, max, added latency, and skipped frames. Stalls over two frames are split into network / main thread / decode. It also shows the decoder (hardware or software) and a plain-text list of causes. An Off/Auto/Smooth switch at the top changes pacing for the current stream.
- **Settings › Video › Frame pacing:** Off / Auto / Smooth, the default for new streams. Defaults to Off, so stock behavior is unchanged until you opt in.
- **Linux: Hardware video decoding (VA-API)**, off by default, needs a restart. Chromium decodes in software on Linux without these feature flags, and the Flatpak never set them. A CPU decoder falling behind is a likely cause of the Flatpak's 33-70 ms stalls. The overlay's Decoder line says whether this applies.
- The debug panel's stats loop ran `getStats()` and rebuilt its charts 30× a second even while hidden. It now skips when the panel is closed.

## Notes / limits

- The overlay's pacing switch doesn't save to settings. Saving settings mid-stream re-renders the stream page, whose `useEffect` has no dependency list and re-binds the player (pre-existing).
- 60 fps on a display that isn't a multiple of 60 (e.g. 144 Hz) still alternates 2/3 refreshes per frame. The overlay says so, and VRR or a 120/240 Hz mode fixes it.
- Not yet tested: Linux/Flatpak, the VA-API flags, and pacing together with the upscaler on a live stream.
