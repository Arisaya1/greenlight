import React from 'react'

// F9 toggles mouse & keyboard capture while streaming.
//
// xbox-xcloud-player captures input when the video is clicked: it takes pointer lock,
// makes the page fullscreen and locks the keyboard, and only forwards keys and mouse
// while the pointer is locked. Releasing that (to reach the stream bar) otherwise means
// holding Esc, and the next click on the video grabs everything again.
//
// F9 off: release pointer lock, keyboard lock and fullscreen, let go of anything held
// on the console side, and ignore clicks on the video so they don't re-capture.
// F9 on: capture again straight away (a keydown counts as a user gesture).

export const MKB_TOGGLE_KEY = 'F9'

export interface MkbToggleState {
    // Pointer is locked to the stream: keyboard & mouse go to the console
    captured: boolean;
    // Capture switched off with F9
    paused: boolean;
}

function inputChannel(xPlayer: any) {
    try {
        return xPlayer?.getChannelProcessor('input')
    } catch {
        return undefined
    }
}

function videoElement(): HTMLVideoElement | null {
    return document.querySelector('#streamComponent video') as HTMLVideoElement | null
}

// Send key-up / no-buttons so nothing stays held on the console after we stop forwarding
function releaseHeldInput(xPlayer: any) {
    const input = inputChannel(xPlayer)
    if (input !== undefined) {
        const held = input._keyboardButtonsState || {}
        for (const keyCode in held) {
            if (held[keyCode] === true) {
                held[keyCode] = false
                input._keyboardFrames?.push({ pressed: false, key: '', keyCode: Number(keyCode) })
            }
        }
        if (input._mouseStateButtons) {
            input._mouseStateButtons = 0
            input._mouseFrames?.push({ X: 0, Y: 0, WheelX: 0, WheelY: 0, Buttons: 0, Relative: 0 })
        }
    }

    // Legacy keyboard → gamepad mapping
    const kb = xPlayer?._keyboardDriver
    if (kb?._keyboardState !== undefined) {
        for (const button in kb._keyboardState) {
            if (button !== 'GamepadIndex') kb._keyboardState[button] = 0
        }
    }
}

export default function useMkbToggle(xPlayer: any, enabled: boolean): MkbToggleState {
    const [captured, setCaptured] = React.useState(document.pointerLockElement !== null)
    const [paused, setPaused] = React.useState(false)
    const pausedRef = React.useRef(false)

    React.useEffect(() => {
        const onLockChange = () => setCaptured(document.pointerLockElement !== null)
        document.addEventListener('pointerlockchange', onLockChange)
        return () => document.removeEventListener('pointerlockchange', onLockChange)
    }, [])

    React.useEffect(() => {
        if (!enabled) return

        const setPausedBoth = (value: boolean) => {
            pausedRef.current = value
            setPaused(value)
        }

        const release = () => {
            setPausedBoth(true)
            releaseHeldInput(xPlayer)
            xPlayer?._keyboardDriver?.stop()

            const input = inputChannel(xPlayer)
            if (input !== undefined) input._mouseLocked = false

            const nav = navigator as any
            if (nav.keyboard && typeof nav.keyboard.unlock === 'function') nav.keyboard.unlock()
            if (document.pointerLockElement !== null) document.exitPointerLock()
            if (document.fullscreenElement !== null) {
                document.exitFullscreen().catch((error) => console.log('[MKB] exitFullscreen failed:', error))
            }
            console.log('[MKB] Keyboard & mouse released (F9)')
        }

        const capture = () => {
            setPausedBoth(false)
            xPlayer?._keyboardDriver?.start()

            const input = inputChannel(xPlayer)
            const video = videoElement()
            if (input === undefined || video === null) return
            input._mouseActive = true
            input._touchActive = false
            // Also goes fullscreen and locks the keyboard, same as clicking the video
            input.requestPointerLockWithUnadjustedMovement(video)
            console.log('[MKB] Keyboard & mouse captured (F9)')
        }

        const onKey = (e: KeyboardEvent) => {
            if (e.key !== MKB_TOGGLE_KEY && e.code !== MKB_TOGGLE_KEY) return
            // Capture phase on window: runs before the player's listeners, so F9 is never
            // forwarded to the console
            e.preventDefault()
            e.stopImmediatePropagation()
            if (e.type !== 'keydown' || e.repeat) return

            if (pausedRef.current) {
                capture()
            } else {
                release()
            }
        }

        // While paused, a click on the video must not grab the pointer again
        const onPointer = (e: PointerEvent) => {
            if (!pausedRef.current) return
            const target = e.target as Element | null
            if (target !== null && target.closest('#streamComponent') !== null) {
                e.stopPropagation()
            }
        }

        window.addEventListener('keydown', onKey, true)
        window.addEventListener('keyup', onKey, true)
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('pointerup', onPointer, true)

        return () => {
            window.removeEventListener('keydown', onKey, true)
            window.removeEventListener('keyup', onKey, true)
            window.removeEventListener('pointerdown', onPointer, true)
            window.removeEventListener('pointerup', onPointer, true)
            if (pausedRef.current) xPlayer?._keyboardDriver?.start()
        }
    }, [xPlayer, enabled])

    return { captured, paused }
}
