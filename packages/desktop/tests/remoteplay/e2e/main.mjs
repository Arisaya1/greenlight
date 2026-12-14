// Electron main process for the Remote Play end-to-end ICE test.
//
// A werift peer plays the Xbox console. The Greenlight client is real Chromium WebRTC
// (renderer.html). The "home network" is simulated by rewriting the console's own
// candidates to an unroutable LAN address (198.18.0.50), so the only way to reach it
// is an address the client learns some other way: Teredo (old code) or
// /configuration serverDetails (PR #8). The console's real address plays the
// "public address as seen by the Xbox servers".
//
// Away from home, the console usually can't open a connection to the client: the
// client's router drops packets it didn't ask for. The scenarios model that by NOT
// giving the console the client's candidates (consoleCanReachClient: false), so the
// connection only comes up if the client can reach the console. The last scenario
// gives them, to show what happens when the console can reach the client (for
// example when both ends have public IPv6).
import { app, BrowserWindow, ipcMain } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const here = path.dirname(fileURLToPath(import.meta.url))
const tmp = process.env.REMOTEPLAY_TMP
const require = createRequire(import.meta.url)
const { RTCPeerConnection: ConsolePeer, RTCIceCandidate } = require('werift')
const { buildRemoteCandidates } = await import(path.join(tmp, 'remoteice.mjs'))
const { legacyRemoteCandidates, teredoAddress } = await import(path.join(tmp, 'fixtures.mjs'))

const UNREACHABLE_LAN = '198.18.0.50'
const TEREDO_SERVER = '198.51.100.1'

const SCENARIOS = {
    // Console whose Teredo can't qualify (typical behind CGNAT): only its LAN address.
    old_code_no_teredo:            { build: (lan, pub) => legacyRemoteCandidates([lan, END]) },
    // Same console with old code, but the console CAN reach the client (e.g. IPv6 on both ends).
    old_code_console_reaches_client: { consoleCanReachClient: true, build: (lan, pub) => legacyRemoteCandidates([lan, END]) },
    pr8_with_configuration:        { build: (lan, pub) => buildRemoteCandidates([lan, END], { serverDetails: { ipAddress: pub.ip, port: pub.port, ipV4Address: pub.ip, ipV4Port: pub.port, ipV6Address: null, ipV6Port: 0 } }) },
    pr8_configuration_failed:      { build: (lan, pub) => buildRemoteCandidates([lan, END], undefined) },
    // Console with a qualified Teredo address: the old code already decoded the public IPv4.
    old_code_with_teredo:          { build: (lan, pub) => legacyRemoteCandidates([lan, teredo(pub), END]) },
    // Public IPv4 known but not reachable inbound (stands in for a CGNAT address).
    pr8_public_ip_not_reachable:   { build: (lan, pub) => buildRemoteCandidates([lan, END], { serverDetails: { ipV4Address: '198.18.0.60', ipV4Port: pub.port } }) },
}
const END = { candidate: 'a=end-of-candidates', messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' }
const teredo = (pub) => ({ candidate: `a=candidate:2 1 UDP 100 ${teredoAddress(TEREDO_SERVER, pub.ip, pub.port)} ${pub.port} typ host `, messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' })

const consoles = {}
const results = {}

ipcMain.handle('sdp', async (_e, scenario, offerSdp) => {
    const pc = new ConsolePeer({ iceUseIpv6: false })
    consoles[scenario] = pc
    pc.onDataChannel.subscribe(() => {})
    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp })
    await pc.setLocalDescription(await pc.createAnswer())
    // wait for gathering
    for(let i = 0; i < 50 && pc.iceGatheringState !== 'complete'; i++){ await new Promise(r => setTimeout(r, 100)) }
    // The Xbox answers without candidates; they come later through /ice.
    return pc.localDescription.sdp.split('\r\n').filter(l => !l.startsWith('a=candidate:') && l !== 'a=end-of-candidates').join('\r\n')
})

ipcMain.handle('ice', async (_e, scenario, clientCandidates) => {
    const pc = consoles[scenario]
    for(const c of (SCENARIOS[scenario].consoleCanReachClient ? clientCandidates : [])){
        try { await pc.addIceCandidate(new RTCIceCandidate(c)) } catch {}
    }
    const host = pc.localDescription.sdp.split('\r\n').find(l => l.startsWith('a=candidate:') && / typ host/.test(l) && /\d+\.\d+\.\d+\.\d+/.test(l.split(' ')[4]))
    const parts = host.split(' ')
    const pub = { ip: parts[4], port: parseInt(parts[5], 10) }
    // The console's LAN candidate: same port, unroutable address.
    const lan = { candidate: `a=candidate:1 1 UDP 2130706431 ${UNREACHABLE_LAN} ${pub.port} typ host `, messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' }
    return SCENARIOS[scenario].build(lan, pub)
})

ipcMain.on('log', (_e, s, m) => console.error(`[${s}] ${m}`))

app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } })
    const ready = new Promise(r => ipcMain.once('ready', r))
    await win.loadFile(path.join(here, 'renderer.html'))
    await ready
    for(const scenario of Object.keys(SCENARIOS)){
        const done = new Promise(r => ipcMain.once('result', (_e, s, res) => r(res)))
        win.webContents.send('run', { scenario, tmp })
        results[scenario] = await done
        try { await consoles[scenario].close() } catch {}
    }
    process.stdout.write('REMOTEPLAY_RESULTS ' + JSON.stringify(results) + '\n')
    app.exit(0)
})
