// node dbg/latency/run-real.mjs [changes]
// The real xbox-xcloud-player input code, stock vs. with renderer/lib/lowlatencyinput.ts.
// Needs real-player.bundle.js: node dbg/latency/build-real.mjs
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'
import { fileURLToPath } from 'node:url'; import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)('playwright')
const dir = path.dirname(fileURLToPath(import.meta.url))
const srv = http.createServer((q, r) => r.end(fs.readFileSync(path.join(dir, path.basename(q.url)))))
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/input-lab.html`
const changes = +(process.argv[2] || 400)
const b = await chromium.launch()
const out = {}
for (const [label, extra] of [['idle main thread', {}], ['busy main thread (avg 4 ms task every 20 ms)', { busyEveryMs: 20, busyTaskMs: 4 }]]) {
    console.log(`\n## real xbox-xcloud-player 0.2.11, ${label} (${changes} changes)`)
    console.log('config                 | mean  | p50   | p95   | p99   | max   | lost | packets/s')
    console.log('-----------------------|-------|-------|-------|-------|-------|------|----------')
    out[label] = []
    for (const [mode, lowLatency] of [['legacy', false], ['legacy', true], ['newdriver', false], ['newdriver', true]]) {
        const p = await b.newPage(); await p.goto(url)
        const r = await p.evaluate(([m, o]) => window.runReal(m, o), [mode, { lowLatency, changes, ...extra }])
        await p.close(); out[label].push(r)
        const f = x => x.toFixed(1).padStart(5)
        console.log(`${r.name.padEnd(22)} | ${f(r.mean)} | ${f(r.p50)} | ${f(r.p95)} | ${f(r.p99)} | ${f(r.max)} | ${String(r.lost).padStart(4)} | ${r.pps.toFixed(0)}`)
    }
}
fs.writeFileSync(path.join(dir, 'results-real.json'), JSON.stringify(out, null, 2))
await b.close(); srv.close()
