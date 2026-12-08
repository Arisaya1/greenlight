// node dbg/latency/run-video.mjs [secs] -> receive-side latency per presentation path
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)('playwright')
const dir = path.dirname(fileURLToPath(import.meta.url))
const srv = http.createServer((q, r) => r.end(fs.readFileSync(path.join(dir, path.basename(q.url.split('?')[0])))))
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/video-lab.html`
const secs = +(process.argv[2] || 10)
const runs = [
    ['video', {}],
    ['video', { jitterBufferTarget: 0 }],
    ['rafdraw', {}],
    ['arrival', {}],
]
const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--enable-blink-features=RTCVideoFrameMetadata'] })
const out = []
const f = x => x == null ? '   - ' : x.toFixed(1).padStart(5)
console.log(`720p60 loopback, ${secs}s each`)
console.log('path                 | dec fps | shown fps | jitbuf | decode | cap→recv | recv→shown p50/p95 | cap→shown mean')
for (const [p, o] of runs) {
    const pg = await b.newPage({ viewport: { width: 1280, height: 720 } }); await pg.goto(url)
    const r = await pg.evaluate(([p, o, s]) => window.run(p, { ...o, secs: s }), [p, o, secs])
    await pg.close(); out.push(r)
    const label = p + (o.jitterBufferTarget !== undefined ? ` jbt=${o.jitterBufferTarget}` : '')
    console.log(`${label.padEnd(20)} | ${f(r.decodedFps)}   | ${f(r.shownFps)}     | ${f(r.jitterBufferMs)}  | ${f(r.decodeMs)}  | ${f(r.capToRecv?.mean)}    | ${f(r.recvToShown?.p50)} / ${f(r.recvToShown?.p95)}     | ${f(r.capToShown?.mean)}   ${r.codec || ''} desync=${r.desyncHonored}`)
}
fs.writeFileSync(path.join(dir, 'results-video.json'), JSON.stringify(out, null, 2))
await b.close(); srv.close()
