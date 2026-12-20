// End-to-end ICE test: real Chromium WebRTC (Electron) client against a simulated console.
// Run: yarn desktop test:remoteplay (needs electron + werift installed; uses xvfb-maybe).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes, createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const desktop = path.resolve(here, '../..')
const tmp = path.join(here, '.tmp')
const require = createRequire(import.meta.url)

function strip(src, out){
    const code = stripTypeScriptTypes(readFileSync(src, 'utf8')).replace(/from '(\.\/[^']+)\.ts'/g, "from '$1.mjs'")
    writeFileSync(out, code)
}

test('remote play ICE: which candidate lists can reach a console outside the LAN', () => {
    mkdirSync(tmp, { recursive: true })
    strip(path.join(desktop, 'main/helpers/remoteice.ts'), path.join(tmp, 'remoteice.mjs'))
    strip(path.join(here, 'fixtures.ts'), path.join(tmp, 'fixtures.mjs'))
    strip(path.join(desktop, 'renderer/lib/iceroute.ts'), path.join(tmp, 'iceroute.mjs'))

    const electron = require('electron')
    const args = [electron, '--no-sandbox', '--disable-gpu', path.join(here, 'e2e/main.mjs')]
    const env = { ...process.env, REMOTEPLAY_TMP: tmp, ELECTRON_DISABLE_SECURITY_WARNINGS: '1' }
    delete env.NODE_OPTIONS
    // On Linux without a display, wrap in xvfb-maybe (as test:hdr does).
    const xvfbMaybe = path.join(path.dirname(require.resolve('xvfb-maybe/package.json')), require('xvfb-maybe/package.json').bin['xvfb-maybe'] ?? 'src/xvfb-maybe.js')
    const run = spawnSync(process.execPath, [xvfbMaybe, '--', ...args], { env, encoding: 'utf8', timeout: 180000 })
    const line = (run.stdout || '').split('\n').find(l => l.startsWith('REMOTEPLAY_RESULTS '))
    assert.ok(line, 'electron run produced no results:\n' + run.stdout + '\n' + run.stderr)
    const r = JSON.parse(line.slice('REMOTEPLAY_RESULTS '.length))
    console.log(JSON.stringify(r, null, 2))

    assert.equal(r.old_code_no_teredo.connected, false, 'old code should NOT reach a console that has no Teredo address')
    assert.equal(r.pr8_with_configuration.connected, true, 'PR #8 should reach it through the /configuration address')
    assert.match(r.pr8_with_configuration.selectedRemote ?? '', /^\d+\.\d+\.\d+\.\d+ \d+ host$/)
    // The "public" address is this machine's own IPv4, which may be private on CI runners.
    const injected = r.pr8_with_configuration.remoteCandidates[1].split(' ')[4]
    assert.equal(r.pr8_with_configuration.selectedRemote.split(' ')[0], injected, 'connected through the address from /configuration')
    assert.match(r.pr8_with_configuration.route, /^direct /)
    assert.equal(r.pr8_configuration_failed.connected, false, 'without /configuration there is still nothing to reach')
    assert.equal(r.old_code_with_teredo.connected, true, 'old code already works when the console has Teredo')
    assert.equal(r.pr8_public_ip_not_reachable.connected, false, 'if the public IPv4 refuses inbound (CGNAT), no candidate list helps')
    assert.equal(r.old_code_console_reaches_client.connected, true, 'old code connects when the console can open the connection itself')
    assert.match(r.old_code_console_reaches_client.selectedRemote ?? '', /prflx$/)
    assert.equal(r.old_code_console_reaches_client.route, 'direct; the console reached us first (peer-reflexive)')
})
