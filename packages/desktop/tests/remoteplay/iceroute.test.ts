// Unit tests for renderer/lib/iceroute.ts (the Remote Play route logger).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addressKind, describeCandidatePairs, describeRoute, selectedIceRoute } from '../../renderer/lib/iceroute.ts'

function stats(reports: any[]){ return new Map(reports.map(r => [r.id, r])) }

test('addressKind', () => {
    assert.equal(addressKind('192.168.1.20'), 'private-ipv4')
    assert.equal(addressKind('10.0.0.3'), 'private-ipv4')
    assert.equal(addressKind('100.72.1.9'), 'cgnat-ipv4')
    assert.equal(addressKind('203.0.113.7'), 'public-ipv4')
    assert.equal(addressKind('2406:2d40:1::5'), 'ipv6')
    assert.equal(addressKind('2001:0:c633:6401:8000:3231:3fff:fdfd'), 'teredo')
    assert.equal(addressKind('4b1f0c2e-1.local'), 'mdns')
    assert.equal(addressKind(undefined), 'unknown')
})

test('selected pair via transport.selectedCandidatePairId (Chromium)', () => {
    const r = selectedIceRoute(stats([
        { id: 'T1', type: 'transport', selectedCandidatePairId: 'CP1' },
        { id: 'CP1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded' },
        { id: 'L1', type: 'local-candidate', candidateType: 'srflx', address: '198.51.100.20', port: 50000, protocol: 'udp' },
        { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '203.0.113.7', port: 9002, protocol: 'udp' },
    ]))
    assert.equal(r.summary, 'direct over IPv4 to the console\'s public address')
    assert.equal(r.remote?.port, 9002)
})

test('falls back to a nominated succeeded pair (Firefox-style stats)', () => {
    const r = selectedIceRoute(stats([
        { id: 'CP1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'succeeded', nominated: true },
        { id: 'L1', type: 'local-candidate', candidateType: 'host', address: '2001:db8::2' },
        { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '2406:2d40:1::5' },
    ]))
    assert.equal(r.summary, 'direct over IPv6')
})

test('relay wins the description', () => {
    assert.equal(describeRoute({ candidateType: 'relay', address: '20.0.0.1' }, { candidateType: 'host', address: '203.0.113.7' }), 'relayed through a TURN server')
})

test('no pair', () => {
    assert.equal(selectedIceRoute(stats([{ id: 'T1', type: 'transport' }])).summary, 'no selected candidate pair')
})

test('describeCandidatePairs lists every pair with its state and check counts', () => {
    const reports = [
        { id: 'L1', type: 'local-candidate', candidateType: 'srflx', address: '100.72.1.5', port: 40000, protocol: 'udp' },
        { id: 'R1', type: 'remote-candidate', candidateType: 'host', address: '203.0.113.7', port: 9002, protocol: 'udp' },
        { id: 'L2', type: 'local-candidate', candidateType: 'host', address: '2001:db8::5', port: 40001, protocol: 'udp' },
        { id: 'R2', type: 'remote-candidate', candidateType: 'host', address: '2001:db8:1::50', port: 9002, protocol: 'udp' },
        { id: 'P1', type: 'candidate-pair', localCandidateId: 'L1', remoteCandidateId: 'R1', state: 'failed', requestsSent: 12, responsesReceived: 0 },
        { id: 'P2', type: 'candidate-pair', localCandidateId: 'L2', remoteCandidateId: 'R2', state: 'in-progress', requestsSent: 3 },
    ]
    const lines = describeCandidatePairs({ forEach: (cb) => reports.forEach(cb) })
    assert.deepEqual(lines, [
        'srflx 100.72.1.5:40000 (cgnat-ipv4) -> host 203.0.113.7:9002 (public-ipv4) failed (sent 12, received 0)',
        'host 2001:db8::5:40001 (ipv6) -> host 2001:db8:1::50:9002 (ipv6) in-progress (sent 3, received 0)',
    ])
    assert.deepEqual(describeCandidatePairs({ forEach: () => {} }), [])
})
