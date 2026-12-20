// Regression test: the session object returned by getPlayerState / activeSessions is
// sent to the renderer over Electron IPC (structured clone). PR #8 stored a Promise on
// it once the session was Provisioned, so every reply failed with "Failed to serialize
// arguments" and Remote Play hung on "We are getting your stream ready...".
//
// Run: yarn desktop test:remoteplay
import { test } from 'node:test'
import assert from 'node:assert/strict'

import StreamManager from '../../main/helpers/streammanager.ts'

const SESSION = '0C894CB9-802F-4377-8C3A-A261BCD4DC7F'

function makeManager(configuration: Promise<any>){
    const api = { getConfiguration: () => configuration }
    const application = { _xHomeApi: api, _xCloudApi: api, log: () => {} }
    const manager = new StreamManager(application)
    manager._sessions[SESSION] = { id: SESSION, target: 'console', path: 'v5/sessions/home/'+SESSION, type: 'home', playerState: 'started' }
    return manager
}

test('session stays IPC-serializable while /configuration is pending', () => {
    const manager = makeManager(new Promise(() => {}))
    manager.getConfiguration(SESSION)
    assert.doesNotThrow(() => structuredClone(manager.getSession(SESSION)))
})

test('session stays IPC-serializable after /configuration resolved, and the value is cached', async () => {
    const configuration = { serverDetails: { ipAddress: '203.0.113.7', port: 51234 } }
    const manager = makeManager(Promise.resolve(configuration))
    assert.deepEqual(await manager.getConfiguration(SESSION), configuration)
    assert.doesNotThrow(() => structuredClone(manager.getSession(SESSION)))
    assert.deepEqual(await manager.getConfiguration(SESSION), configuration)
})
