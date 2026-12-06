import {
    screen,
    BrowserWindow,
    BrowserWindowConstructorOptions,
} from 'electron'
import Store from 'electron-store'
import path from 'node:path'

export default (windowName: string, options: BrowserWindowConstructorOptions): BrowserWindow => {
    const key = 'window-state'
    const name = `window-state-v2-${windowName}`
    const store = new Store({ name })
    const defaultSize = {
        width: options.width,
        height: options.height,
    }
    let state = {}

    const restore = () => store.get(key, defaultSize)

    const getCurrentPosition = () => {
        win.removeMenu()
        const position = win.getPosition()
        const size = win.getSize()
        return {
            x: position[0],
            y: position[1],
            width: size[0],
            height: size[1],
        }
    }

    const windowWithinBounds = (windowState, bounds) => {
        return (
            windowState.x >= bounds.x &&
      windowState.y >= bounds.y &&
      windowState.x + windowState.width <= bounds.x + bounds.width &&
      windowState.y + windowState.height <= bounds.y + bounds.height
        )
    }

    const resetToDefaults = () => {
        const bounds = screen.getPrimaryDisplay().bounds
        return Object.assign({}, defaultSize, {
            x: (bounds.width - defaultSize.width) / 2,
            y: (bounds.height - defaultSize.height) / 2,
        })
    }

    const ensureVisibleOnSomeDisplay = windowState => {
        const visible = screen.getAllDisplays().some(display => {
            return windowWithinBounds(windowState, display.bounds)
        })
        if (!visible) {
            // Window is partially or fully not visible now.
            // Reset it to safe defaults.
            return resetToDefaults()
        }
        return windowState
    }

    const saveState = () => {
        if (!win.isMinimized() && !win.isMaximized()) {
            Object.assign(state, getCurrentPosition())
        }
        store.set(key, state)
    }

    state = ensureVisibleOnSomeDisplay(restore())

    // Blink features are one comma-separated list per window, and it replaces the
    // --enable-blink-features command-line switch for that window's renderer. So every
    // feature the window needs has to be merged into this one list.
    // CanvasHDR: lets the stream canvas output extended-range (HDR) pixels
    const blinkFeatures = ['CanvasHDR']
    for (const f of (options.webPreferences?.enableBlinkFeatures || '').split(',')) {
        if (f.trim() && !blinkFeatures.includes(f.trim())) blinkFeatures.push(f.trim())
    }

    const browserOptions: BrowserWindowConstructorOptions = {
        ...options,
        ...state,
        webPreferences: {
            // nodeIntegration: true,
            // contextIsolation: false,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            preload: path.join(__dirname, 'preload.js'),
            ...options.webPreferences,
            enableBlinkFeatures: blinkFeatures.join(','),
        },
        autoHideMenuBar: true,
    }
    const win = new BrowserWindow(browserOptions)

    win.on('close', saveState)

    return win
}