import { contextBridge, ipcRenderer, shell } from 'electron'
import pkg from '../package.json'

export const Preload = {

    send(channel:string, action:string, data = {}){
        return new Promise((resolve, reject) => {
            const requestId = Math.round(Math.random()*1000)

            ipcRenderer.send(channel, {
                id: requestId,
                action: action,
                data: data,
            })

            // Wait for event back..
            const callbackFunction = (event, args) => {
                if(args.action === action && args.id === requestId){
                    ipcRenderer.removeListener(channel, callbackFunction)
                    
                    if(args.error === undefined)
                        resolve(args.data)
                    else {
                        // if(args.error.status){
                        //     alert('HTTP Status: ' + args.error.status + '\nPath:' + args.error.url + '\n' + args.error.body)
                        // } else {
                        //     alert(args.error)
                        // }
                        reject(args.error)
                    }
                }
            }

            ipcRenderer.on(channel, callbackFunction)

        })
    },

    on(channel:string, listener){

        const wrapEvent = (event, args) => {
            listener(event, args.action, args.data)
        }

        ipcRenderer.on(channel, wrapEvent)

        return wrapEvent
    }, 

    onAction(channel:string, action:string, listener){

        const wrapEvent = (event, args) => {
            if(args.action === action){
                listener(event, args.data)
            }
        }

        ipcRenderer.on(channel, wrapEvent)

        return wrapEvent
    },

    removeListener(channel:string, listener){
        ipcRenderer.removeListener(channel, listener)
    },

    openExternal(url:string){
        shell.openExternal(url)
    },

    getVersion(){
        return pkg.version
    },

    // Steam Game Mode: gamescope's HDR state, polled by the main process. null elsewhere.
    getGamescopeHdr(){
        try {
            return ipcRenderer.sendSync('greenlight-gamescope-hdr') as { available: boolean; outputHdr: boolean; supportsHdr: boolean; sdrWhite: number | null } | null
        } catch {
            return null
        }
    },

    // Ask gamescope to show SDR white at this many nits (Game Mode HDR), null to restore.
    setGamescopeSdrWhite(nits: number | null){
        ipcRenderer.send('greenlight-gamescope-sdr-white', nits)
    },

    // Window-system facts for the HDR panel: whether this window can be HDR at all.
    getDisplayInfo(){
        try {
            return ipcRenderer.sendSync('greenlight-display-info') as { platform: string; session: string; nativeHdrBlocker: string | null }
        } catch {
            return null
        }
    },

    isWebUI(){
        return false
    },
}

contextBridge.exposeInMainWorld('Greenlight', Preload)