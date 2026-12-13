// Unit tests for main/helpers/remoteice.ts (Remote Play over the internet, PR #8).
//
// Run: yarn desktop test:remoteplay
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Address6 } from 'ip-address'

import {
    buildRemoteCandidates,
    consoleAddressesFromConfiguration,
    consoleAddressesFromTeredo,
} from '../../main/helpers/remoteice.ts'
import { candidate, END, endpoints, legacyRemoteCandidates, teredoAddress } from './fixtures.ts'

const LAN = '192.168.1.50'            // console's LAN address (unreachable from outside)
const PUBLIC4 = '203.0.113.7'         // home's public IPv4 as the Xbox servers see it
const PUBLIC6 = '2001:db8:1234::50'   // console's native public IPv6
const TEREDO_SERVER = '198.51.100.1'

// A /configuration response shaped like the one documented by XStreaming
// (docs/3.Stream.md) and read by Better xCloud.
const configuration = {
    keepAlivePulseInSeconds: 300,
    serverDetails: {
        ipAddress: PUBLIC4, port: 51234,
        ipV4Address: PUBLIC4, ipV4Port: 51234,
        ipV6Address: null, ipV6Port: 0,
        iceExchangePath: 'v5/sessions/home/00000000-0000-0000-0000-000000000000/ice',
        stunServerAddress: null,
    },
}

test('fixture: teredoAddress() round-trips through ip-address', () => {
    const t = new Address6(teredoAddress(TEREDO_SERVER, PUBLIC4, 51234)).inspectTeredo()
    assert.equal(t.client4, PUBLIC4)
    assert.equal(t.server4, TEREDO_SERVER)
    assert.equal(t.udpPort, '51234')
})

test('FAILURE (old code): console without Teredo -> no public address at all', () => {
    // What a console sends when Teredo can't qualify (common behind CGNAT, e.g. Starlink):
    // only its LAN address.
    const consoleIce = [candidate(LAN, 9002), END]
    const old = endpoints(legacyRemoteCandidates(consoleIce))
    assert.deepEqual(old, [`${LAN} 9002`])
    assert.ok(!old.some(e => e.startsWith(PUBLIC4)), 'old code never learns the public address')
})

test('FIX: same console + /configuration -> public address on its port and on 9002', () => {
    const consoleIce = [candidate(LAN, 9002), END]
    const result = buildRemoteCandidates(consoleIce, configuration)
    assert.deepEqual(endpoints(result), [`${LAN} 9002`, `${PUBLIC4} 51234`, `${PUBLIC4} 9002`])
})

test('old code already had the public IPv4 when the console has a working Teredo address', () => {
    // Important for diagnosis: with a qualified Teredo address, PR #8 adds no new IPv4
    // address over the old code. Only consoles without Teredo gain a candidate.
    const consoleIce = [candidate(LAN, 9002), candidate(teredoAddress(TEREDO_SERVER, PUBLIC4, 51234), 9002, { foundation: 2 }), END]
    const old = endpoints(legacyRemoteCandidates(consoleIce))
    assert.ok(old.includes(`${PUBLIC4} 51234`))
    assert.ok(old.includes(`${PUBLIC4} 9002`))

    const fresh = endpoints(buildRemoteCandidates(consoleIce, configuration))
    const newOnes = fresh.filter(e => !old.includes(e))
    assert.deepEqual(newOnes, [], 'nothing new when Teredo already gave the same public address')
})

test('console candidates are passed through first and unchanged', () => {
    const consoleIce = [candidate(LAN, 9002, { foundation: 1 }), candidate(PUBLIC6, 9002, { foundation: 2 }), END]
    const result = buildRemoteCandidates(consoleIce, configuration)
    assert.deepEqual(result.slice(0, 2), consoleIce.slice(0, 2))
})

test('exactly one end-of-candidates, and it is last', () => {
    const consoleIce = [candidate(LAN, 9002), END, END]
    const result = buildRemoteCandidates(consoleIce, configuration)
    assert.equal(result.filter(c => c.candidate === 'a=end-of-candidates').length, 1)
    assert.equal(result[result.length - 1].candidate, 'a=end-of-candidates')
})

test('no duplicates when ipAddress and ipV4Address are the same, or the console already offered it', () => {
    const consoleIce = [candidate(PUBLIC4, 9002), END]
    const list = endpoints(buildRemoteCandidates(consoleIce, configuration))
    assert.equal(new Set(list).size, list.length)
    assert.deepEqual(list, [`${PUBLIC4} 9002`, `${PUBLIC4} 51234`])
})

test('added candidates get unique foundations above the console\'s own', () => {
    const consoleIce = [candidate(LAN, 9002, { foundation: 12 }), END]
    const result = buildRemoteCandidates(consoleIce, {
        serverDetails: { ipV4Address: PUBLIC4, ipV4Port: 40000, ipV6Address: PUBLIC6, ipV6Port: 40001 },
    })
    const foundations = result.filter(c => c.candidate !== 'a=end-of-candidates').map(c => c.candidate.split(' ')[0])
    assert.equal(new Set(foundations).size, foundations.length)
    for(const f of foundations.slice(1)){
        assert.ok(parseInt(f.replace('a=candidate:', ''), 10) > 12)
    }
})

test('IPv6 address from /configuration is used too', () => {
    const addrs = consoleAddressesFromConfiguration({ serverDetails: { ipV6Address: PUBLIC6, ipV6Port: 3074 } })
    assert.deepEqual(addrs, { [PUBLIC6]: [3074, 9002] })
})

test('null / zero / missing fields in /configuration are ignored', () => {
    assert.deepEqual(consoleAddressesFromConfiguration(undefined), {})
    assert.deepEqual(consoleAddressesFromConfiguration({}), {})
    assert.deepEqual(consoleAddressesFromConfiguration({ serverDetails: { ipAddress: PUBLIC4, port: 0 } }), { [PUBLIC4]: [9002] })
    assert.deepEqual(consoleAddressesFromConfiguration({ serverDetails: { ipAddress: null as any, port: 51234 } }), {})
})

test('/configuration failing (undefined) falls back to the old Teredo behaviour', () => {
    const consoleIce = [candidate(LAN, 9002), candidate(teredoAddress(TEREDO_SERVER, PUBLIC4, 51234), 9002, { foundation: 2 }), END]
    const fresh = new Set(endpoints(buildRemoteCandidates(consoleIce, undefined)))
    for(const e of endpoints(legacyRemoteCandidates(consoleIce))){
        assert.ok(fresh.has(e), `missing ${e}`)
    }
})

test('Teredo decoding ignores native IPv6 that merely starts with 2001: (old code did not)', () => {
    // 2001:db8:: / 2001:8003:: (a common Australian ISP prefix) are not Teredo. The old code
    // decoded every 2001:* address as Teredo and invented bogus IPv4 candidates.
    const nativeV6 = '2001:8003:1234:5678::50'
    const consoleIce = [candidate(nativeV6, 9002), END]
    assert.deepEqual(consoleAddressesFromTeredo(consoleIce), {})
    assert.ok(endpoints(legacyRemoteCandidates(consoleIce)).length > 1, 'old code added bogus candidates')
    assert.deepEqual(endpoints(buildRemoteCandidates(consoleIce, undefined)), [`${nativeV6} 9002`])
})

test('the strings are valid ICE candidate lines (parse with the RTCIceCandidate grammar)', () => {
    const consoleIce = [candidate(LAN, 9002), END]
    const re = /^a=candidate:\d+ 1 UDP \d+ \S+ \d+ typ (host|srflx|prflx|relay)\s*$/
    for(const c of buildRemoteCandidates(consoleIce, configuration)){
        if(c.candidate === 'a=end-of-candidates'){ continue }
        assert.match(c.candidate, re)
        assert.equal(String(c.sdpMid), '0')
        assert.equal(String(c.sdpMLineIndex), '0')
    }
})
