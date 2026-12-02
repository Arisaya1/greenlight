// Runs the HDR pipeline GPU tests in Electron.
//   node tests/hdr/run.mjs            (Linux CI: wrap in xvfb-run / xvfb-maybe)
// Uses SwiftShader so it works without a GPU; pass --gpu to use the real one.
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktop = path.resolve(here, '../..')
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'greenlight-hdr-test-'))

await build({
    entryPoints: [path.join(here, 'page.ts')],
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    outfile: path.join(out, 'page.js'),
    logLevel: 'warning',
})
fs.writeFileSync(path.join(out, 'index.html'), '<!doctype html><html><body style="margin:0;background:#000"><script src="page.js"></script></body></html>')
fs.writeFileSync(path.join(out, 'main.cjs'), `
const { app, BrowserWindow, protocol } = require('electron')
const path = require('path'), fs = require('fs')
const out = ${JSON.stringify(out)}, pub = ${JSON.stringify(path.join(desktop, 'renderer/public'))}
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
app.whenReady().then(async () => {
    protocol.handle('app', req => {
        const p = new URL(req.url).pathname
        const file = p.startsWith('/shaders/') ? path.join(pub, p) : path.join(out, p === '/' ? 'index.html' : p)
        const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/plain'
        return new Response(fs.readFileSync(file), { headers: { 'content-type': type } })
    })
    // same Blink feature the app enables in create-window.ts
    const w = new BrowserWindow({ show: false, width: 400, height: 200, webPreferences: { enableBlinkFeatures: 'CanvasHDR' } })
    w.webContents.on('console-message', (e) => { if (e.level === 'error') console.error('[renderer]', e.message) })
    await w.loadURL('app://test/')
    const results = await w.webContents.executeJavaScript('runHdrTests()')
    let failed = 0
    for (const r of results) {
        if (!r.ok) failed++
        console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.detail ? '  [' + r.detail + ']' : ''))
    }
    console.log('\\n' + (results.length - failed) + '/' + results.length + ' passed')
    app.exit(failed ? 1 : 0)
})
`)

const require = createRequire(import.meta.url)
const electron = require('electron')
const gpu = process.argv.includes('--gpu')
const args = [path.join(out, 'main.cjs'), '--no-sandbox', ...(gpu ? [] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])]
const env = { ...process.env, NODE_OPTIONS: '' }
const r = spawnSync(electron, args, { env, encoding: 'utf8', timeout: 180000 })
const lines = (r.stdout + r.stderr).split('\n').filter(l => /^(PASS|FAIL|\[renderer\])|passed$/.test(l) || /Error|error:/.test(l) && !/dbus|gl_utils|viz_main|egl|Fontconfig/i.test(l))
console.log(lines.join('\n'))
fs.rmSync(out, { recursive: true, force: true })
process.exit(r.status ?? 1)
