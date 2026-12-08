// Low-latency input: send controller input the moment it changes.
//
// Why: xbox-xcloud-player samples the gamepad and sends input on fixed ~16 ms timers.
// The new driver even uses two unsynchronized ones (Driver/Gamepad.run() polls with
// setTimeout(1000/60) into a queue, Channel/Input.start() sends that queue on
// setInterval(16)). A button press therefore waits up to two timer periods on this
// machine before it is even put on the wire, and a tap shorter than one poll
// period can be missed entirely. Measured in dbg/latency (Chromium, loopback):
//   legacy / new driver: ~9 / ~17 ms mean, up to ~17 / ~31 ms, ~12% of short taps lost
//   this module:         ~2.6 ms mean, ~6 ms p99, no taps lost
//
// How: poll navigator.getGamepads() on a short interval (Chromium clamps it to ~4 ms,
// about its own gamepad backend rate), and on every change queue the state and
// flush an input packet right away, built by the channel's own _createInputPacket
// so the wire format is unchanged. Where Chromium has the Gamepad Event-Driven
// Input API ('gamepadrawinputchanged', --enable-blink-features=GamepadRawInputChangeEvent)
// changes are also picked up the moment the browser sees them. The library's own
// 16 ms loop keeps running untouched and acts as the steady keep-alive.

type Player = any

const POLL_MS = 1 // Chromium clamps repeating timers to ~4 ms; asking for 1 gets the minimum
const MIN_GAP_MS = 2 // at most ~500 packets/s while sticks move continuously

export interface LowLatencyInputStats {
    flushes: number // packets sent early because the state changed
    events: number // changes delivered by 'gamepadrawinputchanged'
}

export function lowLatencyInputSupported() {
    return typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function'
}

// Attaches to the player's input channel once it is open. Returns a stop function.
export function startLowLatencyInput(xPlayer: Player): { stop: () => void; stats: LowLatencyInputStats } {
    const stats: LowLatencyInputStats = { flushes: 0, events: 0 }
    let stopped = false
    let poll: any = null
    let last = ''
    let lastFlush = 0
    let pendingTimer: any = null

    const channel = () => {
        try { return xPlayer.getChannelProcessor('input') } catch { return undefined }
    }

    // Same content the library's 16 ms loop would send, sent now.
    const flush = () => {
        const ch = channel()
        if (!ch || ch._state !== 'connected') return
        const meta = ch.getMetadataQueue()
        const pads = ch.getGamepadQueue()
        const pointers = ch.getPointerQueue()
        const mouse = ch.getMouseQueue()
        const keys = ch.getKeyboardQueue()
        if (!meta.length && !pads.length && !pointers.length) {
            // nothing the library would send on its own; put the rest back
            ch._mouseFrames.unshift(...mouse)
            ch._keyboardFrames.unshift(...keys)
            return
        }
        ch.send(ch._createInputPacket(0, meta, pads, pointers, mouse, keys))
        lastFlush = performance.now()
        stats.flushes++
    }

    const readStates = () => {
        const ch = channel()
        const driver = xPlayer._inputDriver
        if (!ch || !driver) return null
        const states = driver.requestStates()
        if (xPlayer._config?.input_legacykeyboard === true) {
            // legacy mode merges the keyboard mapping into pad 0, like Channel/Input.start()
            const kb = xPlayer._keyboardDriver?.requestState()
            if (!kb) return states
            return [ch.mergeState(states[0], kb, null)]
        }
        if (states[0] && driver._nexusOverrideN === true) states[0].Nexus = 1
        return states
    }

    const check = () => {
        if (stopped) return
        const ch = channel()
        if (!ch || ch._state !== 'connected') return
        const states = readStates()
        if (!states || !states.length) return
        const key = JSON.stringify(states)
        if (key === last) return
        last = key
        ch.queueGamepadStates(states)
        const wait = MIN_GAP_MS - (performance.now() - lastFlush)
        if (wait <= 0) flush()
        else if (!pendingTimer) pendingTimer = setTimeout(() => { pendingTimer = null; flush() }, wait)
    }

    const onRawInput = () => { stats.events++; check() }
    const onKey = () => queueMicrotask(check) // legacy keyboard mapping: keydown/keyup are changes too

    poll = setInterval(check, POLL_MS)
    window.addEventListener('gamepadrawinputchanged', onRawInput)
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)

    return {
        stats,
        stop: () => {
            stopped = true
            clearInterval(poll)
            clearTimeout(pendingTimer)
            window.removeEventListener('gamepadrawinputchanged', onRawInput)
            window.removeEventListener('keydown', onKey)
            window.removeEventListener('keyup', onKey)
        },
    }
}
