import { app as ElectronApp, BrowserWindow, dialog, ipcMain } from 'electron'
import serve from 'electron-serve'
import Store from 'electron-store'
import Debug from 'debug'
import { createWindow, xboxWorker, updater } from './helpers'
import Authentication from './authentication'
import Ipc from './ipc'
import { GamescopeHdr } from './gamescope'
import WebUI from './webui'

import xboxWebApi from 'xbox-webapi'
import xCloudApi from './helpers/xcloudapi'

import pkg from '../package.json'
import { defaultSettings } from '../renderer/context/userContext.defaults'
import fs from 'node:fs'
import nodePath from 'node:path'

import i18n from 'i18next';

// What the renderer needs to know about the window system to pick native or pseudo-HDR.
export interface DisplayInfo {
    platform: string
    session: 'gamescope' | 'wayland' | 'x11' | 'other'
    // Set when this window can't be shown in HDR at all, whatever the canvas draws.
    nativeHdrBlocker: string | null
}

interface startupFlags {
    fullscreen:boolean;
    autoStream:string;
}

export default class Application {

    private _log
    public _store = new Store()
    private _startupFlags: startupFlags = {
        fullscreen: false,
        autoStream: '',
    }

    public _isProduction:boolean = (process.env.NODE_ENV === 'production')
    private _isCi:boolean = (process.env.CI !== undefined)
    private _isMac:boolean = (process.platform === 'darwin')
    private _isWindows:boolean = (process.platform === 'win32')
    private _isQuitting:boolean = false

    // --enable-features is one switch: a second appendSwitch replaces the first value
    // instead of adding to it, so every feature goes into this list and is set once.
    private _enableFeatures: string[] = []
    public _displayInfo: DisplayInfo = { platform: process.platform, session: 'other', nativeHdrBlocker: null }
    // Steam Game Mode: reads gamescope's HDR state and sets its SDR content brightness
    // while the stream uses Game Mode HDR (main/gamescope.ts).
    private _gamescopeHdr: GamescopeHdr | null = null
    private _gamescopeRestored = false

    public _mainWindow
    public _ipc:Ipc
    public _webUI:WebUI
    public _authentication:Authentication

    private t = i18n.t.bind(i18n);

    constructor(){
        console.log(__filename+'[constructor()] Starting Greenlight v'+pkg.version)
        this._log = Debug('greenlight')

        // ElectronApp.commandLine.appendSwitch('use-vulkan')
        // ElectronApp.commandLine.appendSwitch('use-angle', 'vulkan')
        // ElectronApp.commandLine.appendSwitch('enable-features', 'Vulkan,VulkanFromANGLE,DefaultANGLEVulkan,VaapiVideoDecoder,PlatformHEVCDecoderSupport,CanvasOopRasterization')
        // ElectronApp.commandLine.appendSwitch('disable-features', 'UseChromeOSDirectVideoDecoder')
        // ElectronApp.commandLine.appendSwitch('enable-gpu-rasterization')
        // ElectronApp.commandLine.appendSwitch('enable-oop-rasterization')
        ElectronApp.commandLine.appendSwitch('enable-accelerated-video-decode')
        // ElectronApp.commandLine.appendSwitch('ozone-platform-hint', 'x11')
        // ElectronApp.commandLine.appendSwitch('ignore-gpu-blocklist')
        // ElectronApp.commandLine.appendSwitch('no-sandbox')
        ElectronApp.commandLine.appendSwitch('enable-zero-copy')
        this.configureLinuxHdr()

        // GPU switches are read once at startup, so this needs a restart to change.
        const savedSettings = { ...defaultSettings, ...(this._store.get('settings', {}) as object) }

        // Linux: Chromium decodes video in software unless VA-API is switched on. A CPU
        // decoder that falls behind on a big frame shows up as 30-70 ms stalls.
        if (process.platform === 'linux' && savedSettings.video_vaapi === true) {
            console.log(__filename+'[constructor()] VA-API hardware video decoding enabled by settings')
            this._enableFeatures.push('AcceleratedVideoDecodeLinuxGL', 'AcceleratedVideoDecodeLinuxZeroCopyGL', 'VaapiVideoDecoder')
        }
        this.applyEnableFeatures()

        // The renderer asks for this synchronously when it decides between native and
        // pseudo-HDR (lib/hdr/hdr.ts).
        ipcMain.on('greenlight-display-info', (event) => { event.returnValue = this._displayInfo })

        // Game Mode HDR: the renderer reads the polled state synchronously and asks for an
        // SDR content brightness (nits) while it draws with OUT_GAMESCOPE, null to restore.
        ipcMain.on('greenlight-gamescope-hdr', (event) => {
            event.returnValue = this._gamescopeHdr ? this._gamescopeHdr.state : null
        })
        ipcMain.on('greenlight-gamescope-sdr-white', (_event, nits) => {
            if(!this._gamescopeHdr) return
            this._gamescopeHdr.setSdrWhite(typeof nits === 'number' ? nits : null).catch(() => false)
        })

        this.readStartupFlags()
        this.loadApplicationDefaults()

        // ElectronApp.removeAsDefaultProtocolClient('ms-xal-public-beta-000000004c20a908')

        this._ipc = new Ipc(this)
        this._authentication = new Authentication(this)

        this._ipc.startUp()
        this._webUI = new WebUI(this)
    }

    log(namespace = 'application', ...args){
        this._log.extend(namespace)(...args)
    }

    getStartupFlags(){
        return this._startupFlags
    }

    resetAutostream(){
        this._startupFlags.autoStream = ''
    }

    // Sets --enable-features once, keeping anything already on the command line (the
    // Flatpak launcher passes its own).
    applyEnableFeatures(){
        const existing = (ElectronApp.commandLine.getSwitchValue('enable-features') || '').split(',')
        const all = [...existing, ...this._enableFeatures].map(f => f.trim()).filter(f => f !== '')
        const unique = all.filter((f, i) => all.indexOf(f) === i)
        if(unique.length > 0){
            ElectronApp.commandLine.appendSwitch('enable-features', unique.join(','))
            console.log(__filename+'[applyEnableFeatures()] enable-features='+unique.join(','))
        }
    }

    // Real HDR on Linux needs Chromium to talk to the compositor over Wayland with the
    // wp_color_management_v1 protocol (KDE Plasma 6, ...). Chromium turns that on by
    // default since M141; we only make sure it is on and that the window is on Wayland.
    //
    // Steam Game Mode (gamescope) is different: games like Cyberpunk get HDR there by
    // presenting an HDR10 Vulkan swapchain, which gamescope's WSI layer accepts. Chromium
    // composites its own window and never creates such a swapchain, and gamescope offers
    // no colour-management protocol to Wayland clients, so a Chromium window can't switch
    // gamescope to HDR. The renderer is told so and uses pseudo-HDR instead of writing
    // HDR values that gamescope would just clip.
    configureLinuxHdr(){
        if(process.platform !== 'linux') return

        let wanted = process.argv.includes('--native-hdr')
        if(process.argv.includes('--no-native-hdr')) wanted = false
        else if(!wanted){
            try {
                const settings = this._store.get('settings', {}) as { video_hdr_wayland?: boolean }
                wanted = settings.video_hdr_wayland === true
            } catch {
                wanted = false
            }
        }

        const display = process.env.WAYLAND_DISPLAY
        const runtimeDir = process.env.XDG_RUNTIME_DIR
        const socket = display ? (nodePath.isAbsolute(display) ? display : (runtimeDir ? nodePath.join(runtimeDir, display) : '')) : ''
        const haveWayland = socket !== '' && fs.existsSync(socket)
        const gamescope = (process.env.GAMESCOPE_WAYLAND_DISPLAY || '') !== '' || (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase() === 'gamescope'

        // The backend Chromium will use. The Flatpak launcher passes --ozone-platform;
        // without it Electron 38+ picks Wayland on its own when a Wayland socket exists.
        const ozone = (ElectronApp.commandLine.getSwitchValue('ozone-platform') || '').toLowerCase()
        const hint = (ElectronApp.commandLine.getSwitchValue('ozone-platform-hint') || '').toLowerCase()
        let session: DisplayInfo['session']
        if(gamescope) session = 'gamescope'
        else if(ozone === 'wayland' || ozone === 'x11') session = ozone
        else if(hint === 'x11') session = 'x11'
        else session = haveWayland ? 'wayland' : 'x11'

        let blocker: string | null = null
        if(session === 'gamescope'){
            blocker = 'Steam Game Mode with HDR off: the screen is SDR, so this uses pseudo-HDR. Turn on HDR in Steam › Settings › Display '
                + '(HDR panels like the Steam Deck OLED) and Auto switches to Game Mode HDR.'
            this._gamescopeHdr = new GamescopeHdr(process.env.DISPLAY || '')
            this._gamescopeHdr.start()
        } else if(session === 'x11'){
            blocker = haveWayland
                ? 'Greenlight is running on X11, which has no HDR. Turn on "Native HDR on Linux (Wayland)" below and restart Greenlight.'
                : 'No Wayland session: X11 has no HDR, so the screen stays SDR. Use a Wayland desktop with HDR (KDE Plasma 6).'
        }
        this._displayInfo = { platform: process.platform, session, nativeHdrBlocker: blocker }
        console.log(__filename+'[configureLinuxHdr()] display session='+session+' ozone='+(ozone || hint || 'auto')+' wayland='+haveWayland+' nativeHdrWanted='+wanted)

        // Electron picks the ozone platform (X11/Wayland) before this code runs, so an
        // appended --ozone-platform only reaches child processes and splits the browser
        // and GPU process across display servers (no window). The Flatpak launcher
        // (run.sh) chooses the platform instead; elsewhere Electron's auto pick applies.
        if(session === 'wayland'){
            this._enableFeatures.push('WaylandWpColorManagerV1')
        }
    }

    readStartupFlags(){
        this.log('application', __filename+'[readStartupFlags()] Program args detected:', process.argv)

        for(const arg in process.argv){
            if(process.argv[arg].includes('--fullscreen')){
                this.log('application', __filename+'[readStartupFlags()] --fullscreen switch found. Setting fullscreen to true')
                this._startupFlags.fullscreen = true
            }

            if(process.argv[arg].includes('--connect=')){
                const key = process.argv[arg].substring(10)

                this.log('application', __filename+'[readStartupFlags()] --connect switch found. Setting autoStream to', key)
                this._startupFlags.autoStream = key
            }
        }

        this.log('application', __filename+'[readStartupFlags()] End result of startupFlags:', this._startupFlags)
    }

    loadApplicationDefaults(){
        if(this._isProduction === true && this._isCi === false) {
            serve({ directory: 'app' })

        } else if(this._isCi === true) {
            const random = Math.random()*100
            ElectronApp.setPath('userData', `${ElectronApp.getPath('userData')} (${random})`)
            ElectronApp.setPath('sessionData', `${ElectronApp.getPath('userData')} (${random})`)
            this._store.delete('user')
            this._store.delete('auth')

            serve({ directory: 'app' })
        } else {

            ElectronApp.setPath('userData', `${ElectronApp.getPath('userData')} (development)`)
        }

        ElectronApp.whenReady().then(() => {
            updater({
                // debug: true,
                silent: true,
                // The fork ships its builds as GitHub pre-releases, so always consider them.
                prereleases: true,
            }, this)

            this.log('electron', __filename+'[loadApplicationDefaults()] Electron has been fully loaded. Ready to open windows')

            this.openMainWindow()

            // Check authentication
            if(! this._authentication.checkAuthentication()){
                this._authentication.startAuthflow()
            }

        }).catch((error) => {
            this.log('electron', __filename+'[loadApplicationDefaults()] Electron has failed to load:', error)
        })

        ElectronApp.on('window-all-closed', () => {
            if(this._isMac === true){
                this.log('electron', __filename+'[loadApplicationDefaults()] Electron detected that all windows are closed. Running in background...')

            } else {
                this.log('electron', __filename+'[loadApplicationDefaults()] Electron detected that all windows are closed. Quitting app...')
                ElectronApp.quit()
            }
        })

        ElectronApp.on('activate', () => {
            (this._mainWindow !== undefined) ? this._mainWindow.show() : this.openMainWindow()
        })
        ElectronApp.on('before-quit', () => this._isQuitting = true)

        // Put gamescope's SDR content brightness back before exiting, or the Steam UI stays
        // as bright as the last stream's highlights.
        ElectronApp.on('will-quit', (event) => {
            if(!this._gamescopeHdr || this._gamescopeRestored) return
            event.preventDefault()
            this._gamescopeRestored = true
            const done = () => ElectronApp.quit()
            const t = setTimeout(done, 1500)
            this._gamescopeHdr.dispose().finally(() => { clearTimeout(t); done() })
        })
    }

    _webApi:xboxWebApi
    _xHomeApi:xCloudApi
    _xCloudApi:xCloudApi
    _xboxWorker:xboxWorker


    authenticationCompleted(streamingTokens, webToken){
        this.log('electron', __filename+'[authenticationCompleted()] authenticationCompleted called')
        // const tokens = this._authentication._tokens
        this._xHomeApi = new xCloudApi(this, streamingTokens.xHomeToken.data.offeringSettings.regions.find(region => region.isDefault).baseUri.substring(8), streamingTokens.xHomeToken.data.gsToken, 'home')

        if(streamingTokens.xCloudToken !== undefined){
            this._xCloudApi = new xCloudApi(this, streamingTokens.xCloudToken.data.offeringSettings.regions.find(region => region.isDefault).baseUri.substring(8), streamingTokens.xCloudToken.data.gsToken, 'cloud')
        }

        this._webApi = new xboxWebApi({
            token: webToken.data.Token,
            uhs: webToken.data.DisplayClaims.xui[0].uhs,
        })

        this._authentication._isAuthenticating = false
        this._authentication._isAuthenticated = true

        this._webApi.providers.profile.get('/users/me/profile/settings?settings=GameDisplayName,GameDisplayPicRaw,Gamerscore,Gamertag').then((result) => {
            if(result.data.profileUsers.length > 0) {
                for(const setting in result.data.profileUsers[0].settings){

                    if(result.data.profileUsers[0].settings[setting].id === 'Gamertag'){
                        this._store.set('user.gamertag', result.data.profileUsers[0].settings[setting].value)

                    } else if(result.data.profileUsers[0].settings[setting].id === 'GameDisplayPicRaw'){
                        this._store.set('user.gamerpic', result.data.profileUsers[0].settings[setting].value)

                    } else if(result.data.profileUsers[0].settings[setting].id === 'Gamerscore'){
                        this._store.set('user.gamerscore', result.data.profileUsers[0].settings[setting].value)
                    }
                }
            }

            // Run workers
            this._xboxWorker = new xboxWorker(this)
            this._ipc.onUserLoaded()

        }).catch((error) => {
            this.log('electron', __filename+'[authenticationCompleted()] Failed to retrieve user profile:', error)
            dialog.showMessageBox({
                message: this.t('errors.failedToRetrieveUserProfile') + JSON.stringify(error),
                type: 'error',
            })
        })
    }

    openMainWindow(){
        this.log('electron', __filename+'[openMainWindow()] Creating new main window')

        const windowOptions:any = {
            title: 'Greenlight',
            backgroundColor: 'rgb(26, 27, 30)',
        }
        if(this._startupFlags.fullscreen === true){
            windowOptions.fullscreen = true
        }

        // Low-latency input: let the renderer get a 'gamepadrawinputchanged' event per
        // controller change (Chromium DevTrial since M147) instead of only polling.
        // This has to be a window option: the window's own blink-feature list
        // (CanvasHDR) replaces an --enable-blink-features command-line switch.
        const settings = { ...defaultSettings, ...((this._store as any).get('settings', {}) as object) }
        const blinkFeatures = settings.input_lowlatency === true ? 'GamepadRawInputChangeEvent' : undefined

        this._mainWindow = createWindow('main', {
            width: 1280,
            height: 800,
            ...windowOptions,
            webPreferences: { enableBlinkFeatures: blinkFeatures },
        })

        this._mainWindow.on('show', () => {
            this.log('electron', __filename+'[openMainWindow()] Showing Main window.')
        })

        this._mainWindow.on('close', (event) => {
            if(this._isMac === true && this._isQuitting === false){
                event.preventDefault()
                this.log('electron', __filename+'[openMainWindow()] Main window has been hidden')
                this._mainWindow.hide()
            } else {
                this.log('electron', __filename+'[openMainWindow()] Main window has been closed')
                this._mainWindow = undefined
            }
        })

        if (this._isProduction === true && this._isCi === false) {
            this._mainWindow.loadURL('app://./home.html')
        } else {
            const port = process.argv[2] || 3000
            this._mainWindow.loadURL(`http://localhost:${port}/home`)

            if(this._isCi !== true){
                this._mainWindow.webContents.openDevTools()
                this.openGPUWindow()
            }
        }
    }

    _gpuWindow

    openGPUWindow(){
        this._gpuWindow = new BrowserWindow({
            width: 800,
            height: 600,
        })

        // Load chrome://gpu
        this._gpuWindow.loadURL('chrome://gpu')

        // Open DevTools
        this._gpuWindow.webContents.openDevTools()
    }

    quit(){
        ElectronApp.quit()
    }

    restart(){
        this.quit()
        ElectronApp.relaunch()
    }
}

new Application()
