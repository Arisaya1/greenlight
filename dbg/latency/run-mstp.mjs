import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'
import { fileURLToPath } from 'node:url'; import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)('playwright')
const dir = path.dirname(fileURLToPath(import.meta.url))
const srv = http.createServer((q, r) => r.end(fs.readFileSync(path.join(dir, path.basename(q.url)))))
await new Promise(r => srv.listen(0, '127.0.0.1', r))
const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
const p = await b.newPage({ viewport: { width: 1280, height: 720 } })
await p.goto(`http://127.0.0.1:${srv.address().port}/mstp-vs-video.html`)
const r = await p.evaluate(() => compare(8))
console.log(JSON.stringify(r, (k, v) => typeof v === 'number' ? Math.round(v * 10) / 10 : v, 1))
fs.writeFileSync(path.join(dir, 'results-mstp.json'), JSON.stringify(r, null, 2))
await b.close(); srv.close()
