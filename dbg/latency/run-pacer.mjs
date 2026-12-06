// node dbg/latency/run-pacer.mjs -> Greenlight's FramePacer modes vs stock <video>
// Needs pacer.bundle.js (see README).
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'
import { fileURLToPath } from 'node:url'; import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)('playwright')
const dir = path.dirname(fileURLToPath(import.meta.url))
const srv = http.createServer((q, r) => r.end(fs.readFileSync(path.join(dir, path.basename(q.url)))))
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/pacer-lab.html`
const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
const out = []
const f = x => x == null ? '    -' : x.toFixed(1).padStart(5)
for (const jitterMs of [0, 20]) {
    console.log(`\n## 720p60 loopback, sender jitter 0-${jitterMs} ms`)
    console.log('mode     | <video> recv→display p50/p95 | pacer recv→drawn p50/p95 | drawn − <video> display (mean) | pacer delay / shifts')
    for (const mode of ['off', 'auto', 'smooth', 'instant']) {
        const p = await b.newPage({ viewport: { width: 1280, height: 720 } }); await p.goto(url)
        const r = await p.evaluate(([m, j]) => runPacer(m, { secs: 8, jitterMs: j }), [mode, jitterMs])
        await p.close(); out.push(r)
        console.log(`${mode.padEnd(8)} | ${f(r.videoShown?.p50)} / ${f(r.videoShown?.p95)}                | ${f(r.pacerDrawn?.p50)} / ${f(r.pacerDrawn?.p95)}            | ${f(r.pacerVsVideo?.mean)}                          | ${r.pacerStats ? r.pacerStats.delayMs.toFixed(1) + ' / ' + r.pacerStats.shifts : '-'}`)
    }
}
fs.writeFileSync(path.join(dir, 'results-pacer.json'), JSON.stringify(out, null, 2))
await b.close(); srv.close()
