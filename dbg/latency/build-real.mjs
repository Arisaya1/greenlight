// node dbg/latency/build-real.mjs -> real-player.bundle.js
// Fetches xbox-xcloud-player 0.2.11 (the version Greenlight ships) and bundles its
// own input channel and drivers with renderer/lib/lowlatencyinput.ts for run-real.mjs.
import cp from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path'
import { fileURLToPath } from 'node:url'
const dir = path.dirname(fileURLToPath(import.meta.url))
const b = path.join(dir, 'build')
if (!fs.existsSync(path.join(b, 'xp'))) {
    cp.execSync('npm pack xbox-xcloud-player@0.2.11 --silent', { cwd: b, stdio: 'inherit' })
    fs.mkdirSync(path.join(b, 'xp'))
    cp.execSync('tar xzf ../xbox-xcloud-player-0.2.11.tgz', { cwd: path.join(b, 'xp') })
}
cp.execSync('npx -y esbuild@0.25 real-entry.js --bundle --format=iife --outfile=../real-player.bundle.js --log-level=warning', { cwd: b, stdio: 'inherit' })
console.log('built dbg/latency/real-player.bundle.js')
