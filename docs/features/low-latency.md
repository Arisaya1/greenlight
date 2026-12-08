# Low latency: an event-driven client

Branch: `claude/compassionate-thompson-e66ksx`. Proof of concept. Both changes are opt-in, and neither has been tried on a live xCloud or home stream yet.

## The idea

Count what happens between pressing a button and seeing the result:

| # | Stage | Who controls it | Typical |
|---|---|---|---|
| 1 | Controller → browser (USB/BT report, Chromium's gamepad poll) | OS / Chromium | 1-8 ms |
| 2 | **Client input pipeline** (poll timer, queue, send timer) | **Greenlight** | **8.5 ms legacy / 17.4 ms new driver (measured)** |
| 3 | Uplink | network | RTT/2 |
| 4 | Console waits for its next frame tick | console | ~8.3 ms avg at 60 fps |
| 5 | Game sim + render, capture, encode | console / game | 1-3 frames |
| 6 | Downlink | network | RTT/2 |
| 7 | Jitter buffer (xCloud asks for zero playout delay) | Chromium | 3-6 ms |
| 8 | Decode | GPU | 0.3-3 ms |
| 9 | **Present** (wait for rAF / compositor / vsync, pacing delay) | **Greenlight** | **½-2 refreshes, plus 8.5-24 ms with pacing** |
| 10 | Scanout + panel | display | 5-15 ms |

Only stages 2 and 9 are the client's own, and both are built from **fixed timers and queues**: input is sampled and sent on ~16 ms clocks, and video waits for the next animation frame. A timer that runs every *P* ms adds *P*/2 on average and *P* at worst, and two that aren't in step add up.

The rule that removes this: **every client stage reacts to an event the moment it happens, and nothing waits in a queue for a timer.**

- Input: send a packet when the controller state *changes*, not when the next 16 ms tick comes. Use Chromium's per-change gamepad event where it exists.
- Video: draw a frame when it is *decoded*, into a low-latency (`desynchronized`) canvas, not at the next `requestAnimationFrame`.

What is left (network, the console's frame tick, encode/decode, the panel) is the floor for the client. The ideas at the end are the next steps beyond it.

## Input: what the player does today

`xbox-xcloud-player` 0.2.11 (what Greenlight ships):

- **Legacy driver** (default, `input_newgamepad: false`): `Channel/Input.start()` runs one `setInterval(16)` that reads the pad and sends it. Adds 0-16 ms.
- **New driver**: `Driver/Gamepad.run()` reads the pad on `setTimeout(1000/60)` into a queue, and the 16 ms interval sends the queue. Two separate clocks: 0-33 ms.
- Both sample the pad only every ~16 ms, so **a tap shorter than one sample can be missed altogether**.

### The fix: `renderer/lib/lowlatencyinput.ts`

- Reads `navigator.getGamepads()` on a 1 ms interval. Chromium clamps it to ~4 ms, which is about the rate of its own gamepad backend.
- On any change it queues the state and **sends a packet straight away**, built by the channel's own `_createInputPacket()`, so the wire format is unchanged. At most one packet every 2 ms.
- Also listens for `gamepadrawinputchanged`, the Gamepad Event-Driven Input API (Chromium DevTrial since M147). With the setting on, the main process adds `GamepadRawInputChangeEvent` to the main window's `enableBlinkFeatures` when it creates the window. It has to go there: that per-window list (which already holds `CanvasHDR`) replaces an `--enable-blink-features` command-line switch, so a switch alone never reaches the page.
- In legacy mode it merges the keyboard mapping exactly like the player does, and it reacts to `keydown`/`keyup` right away.
- The player's own 16 ms loop keeps running untouched, as the steady keep-alive.

**Settings › Input › Low-latency input** (off by default). It takes effect on the next stream. Restart once so the raw-input event flag applies.

### Measured: the real player code

`dbg/latency/run-real.mjs` bundles xbox-xcloud-player 0.2.11's **own** `Channel/Input`, `Driver/Gamepad` and `Driver/Keyboard`, with and without `lowlatencyinput.ts`. It connects them to a WebRTC data channel (loopback in one Chromium 158 page, same clock on both ends) and drives a mock gamepad. The mock changes state 600 times at random (mean gap 40 ms, at least 4 ms apart). The receiver decodes the real input packets and times each state from the moment the browser sees it to the moment it arrives.

Idle main thread:

| Config | Mean | p50 | p95 | p99 | Lost states | Packets/s |
|---|---|---|---|---|---|---|
| legacy (stock default) | 8.5 ms | 8.6 | 15.5 | 16.5 | 57 / 600 | 63 |
| **legacy + low-latency** | **2.4 ms** | 2.2 | 4.3 | 5.6 | 1 | 84 |
| new driver (stock) | 17.4 ms | 17.7 | 28.3 | 30.9 | 56 / 600 | 62 |
| **new driver + low-latency** | **2.7 ms** | 2.7 | 4.6 | 6.3 | 0 | 76 |

Busy main thread (a random 0-8 ms task every 20 ms, standing in for React, stats and charts):

| Config | Mean | p50 | p95 | p99 | Lost |
|---|---|---|---|---|---|
| legacy | 9.4 ms | 8.3 | 16.4 | 20.1 | 73 |
| **legacy + low-latency** | **2.6 ms** | 2.3 | 5.8 | 7.9 | 1 |
| new driver | 17.7 ms | 18.0 | 29.3 | 32.5 | 56 |
| **new driver + low-latency** | **2.9 ms** | 2.6 | 6.5 | 8.6 | 0 |

So the client's own input delay drops **~6 ms (legacy) / ~15 ms (new driver) on average**, and ~11 / ~24 ms at p99. About 9-12% of states that the stock code never sent are sent now.

The same comparison on stripped-down copies of each strategy (`run-input.mjs`) gives the same numbers. It also shows the limits:

| Strategy | Mean | p99 | Note |
|---|---|---|---|
| `raf` (poll in requestAnimationFrame) | 17.2 | 30.5 | moving the poll to rAF doesn't help |
| `onchange` (= the module) | 2.6 | 4.7 | |
| `spin` (unclamped MessageChannel loop) | 0.7 | 5.5 | ~0.5 ms floor, but uses a whole CPU core |
| `event` (raw input event, simulated with a timer) | 3.8 | 8.3 | the real event is a posted task and should be close to `spin`; this mock is limited by timer precision |

## Video: present on decode ("Instant" pacing)

`FramePacer` already reads decoded frames itself (`MediaStreamTrackProcessor`) and draws them on a canvas. The new **Instant** mode (Settings › Video › Frame pacing, or the Frame times overlay) does the opposite of Auto/Smooth:

- It draws each frame **the moment it is decoded**, without waiting for `requestAnimationFrame`.
- The canvas is created with `desynchronized: true`. Where the platform supports it (Windows, ChromeOS), Chromium then skips the compositor and sends the canvas straight to the display, so a frame can tear.
- There is no schedule, no queue and no skipping. Frame times follow the network, like Off.

### Measured

- **Same frames, two consumers** (`run-mstp.mjs`, joined per frame on the RTP timestamp): `MediaStreamTrackProcessor` gets a decoded frame **7.3 ms before** the `<video>` element presents it (mean; p50 7.2 ms).
- **Greenlight's own `FramePacer`** (`run-pacer.mjs`, bundled from `renderer/lib/framepacer.ts`) on a 720p60 loopback stream, from network receive to on screen (Off) or drawn (pacer):

| Mode | No jitter, p50 / p95 | 0-20 ms sender jitter, p50 / p95 |
|---|---|---|
| Off (stock `<video>`) | 16.1 / 26.4 ms | 16.9 / 27.8 ms |
| Auto | 34.2 / 44.0 | 42.4 / 54.0 |
| Smooth | 38.8 / 69.8 | 50.4 / 67.8 |
| **Instant** | **9.6 / 17.3** | **13.7 / 21.4** |

For Off the time is when the compositor expects the frame on screen. For the pacer modes it is when the frame is drawn, and a non-desynchronized canvas then still waits for the next compositor frame. So Instant is **~3-7 ms ahead of Off and ~25-35 ms ahead of Auto/Smooth** at p50. This is headless Chromium on a CPU-only container with software video coding, so absolute numbers run high (Auto here costs more than the ~8.5 ms measured on real hardware in [frame-pacing.md](frame-pacing.md)). The order of the modes is what carries over.

## Caveats

- Everything is measured in a loopback inside one headless Chromium, with a mock controller. There is no console, no real network and no real display. The input numbers are the client's own delay only. Chromium's gamepad backend poll (stage 1) comes on top and is the same with or without the module.
- **Not yet tried against live xCloud.** The wire format is identical. Stock already sends ~62 packets/s, and the module sends somewhat more (76-87/s in the tests). While a stick moves continuously it can send up to one packet every ~4 ms (~250/s). That is still tiny, ~70 bytes each, but how the console handles that rate is unverified.
- Instant only saves the compositor stage where `desynchronized` is honoured. Elsewhere it still saves the wait for rAF. The upscaler still works with it (`pacerBridge`).

## Beyond the client (not implemented)

- **120 fps streams**, where the service allows them: halves stage 4 (the console's frame tick), the encode slice and the present wait.
- **An unordered, no-retransmit input channel**: input packets carry full state and a sequence number, so a lost packet only needs the next one, not a retransmit that holds up everything queued behind it. The console would have to accept it.
- **VRR / tearing everywhere** (`--disable-gpu-vsync`): removes the vsync wait for `<video>` too, but tears in all of the UI.
- **Dropping the polling floor**: once `gamepadrawinputchanged` ships, the 4 ms poll can go and input becomes truly event-driven (the `spin` row, ~0.5 ms).

## Reproduce

See [dbg/latency/README.md](../../dbg/latency/README.md).
