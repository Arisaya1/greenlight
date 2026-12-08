// node dbg/latency/run-input.mjs [changes] -> table of input-path latency per strategy
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)('playwright')
const dir = path.dirname(fileURLToPath(import.meta.url))
const srv = http.createServer((q, r) => r.end(fs.readFileSync(path.join(dir, path.basename(q.url.split('?')[0]) || 'input-lab.html'))))
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const url = `http://127.0.0.1:${srv.address().port}/input-lab.html`
const changes = +(process.argv[2] || 400)
const scenarios = [
    { label: 'idle main thread', opts: {} },
    { label: 'busy main thread (avg 4 ms task every 20 ms)', opts: { busyEveryMs: 20, busyTaskMs: 4 } },
]
const names = ['legacy', 'newdriver', 'onchange', 'spin', 'event']
const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
const out = {}
for (const sc of scenarios) {
    console.log(`\n## ${sc.label}  (${changes} changes, mean gap 40 ms)`)
    console.log('strategy  | mean  | p50   | p95   | p99   | max   | lost | packets/s')
    console.log('----------|-------|-------|-------|-------|-------|------|----------')
    out[sc.label] = []
    for (const n of names) {
        const p = await b.newPage(); await p.goto(url)
        const r = await p.evaluate(([n, o]) => window.run(n, o), [n, { changes, ...sc.opts }])
        await p.close()
        out[sc.label].push(r)
        const f = x => x.toFixed(1).padStart(5)
        console.log(`${n.padEnd(9)} | ${f(r.mean)} | ${f(r.p50)} | ${f(r.p95)} | ${f(r.p99)} | ${f(r.max)} | ${String(r.lost).padStart(4)} | ${r.pps.toFixed(0)}`)
    }
}
fs.writeFileSync(path.join(dir, 'results-input.json'), JSON.stringify(out, null, 2))
await b.close(); srv.close()
