# Latency lab

Benchmarks behind [docs/features/low-latency.md](../../docs/features/low-latency.md). Each one runs in Playwright's Chromium, on a WebRTC loopback inside one page, so both ends share `performance.now()`. No console or account needed.

```
node dbg/latency/build-real.mjs     # fetch xbox-xcloud-player 0.2.11 + bundle it with lowlatencyinput.ts
node dbg/latency/run-real.mjs 600   # real player input code: stock vs. low-latency input
node dbg/latency/run-input.mjs 500  # stripped-down input strategies (stock, rAF, on-change, spin, event)
node dbg/latency/run-mstp.mjs       # same frames: <video> present vs. MediaStreamTrackProcessor read
npx -y esbuild@0.25 dbg/latency/build/pacer-entry.js --bundle --format=iife \
  --define:process.env.NODE_ENV='"production"' --outfile=dbg/latency/pacer.bundle.js
node dbg/latency/run-pacer.mjs      # Greenlight's FramePacer: off / auto / smooth / instant
node dbg/latency/run-video.mjs 6    # receive pipeline stages from getStats
```

| File | What |
|---|---|
| `input-lab.html` | mock gamepad (state changes on a random schedule), data-channel loopback, input strategies, `runReal()` for the bundled player |
| `video-lab-loopback.js` | canvas source → WebRTC loopback, optional sender jitter |
| `video-lab.html`, `mstp-vs-video.html`, `pacer-lab.html` | video pages |
| `results-*.txt/json` | the runs quoted in the doc |

Generated (gitignored): `real-player.bundle.js`, `pacer.bundle.js`, `build/xp/`.
