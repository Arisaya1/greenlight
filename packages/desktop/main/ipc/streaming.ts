import IpcBase from './base'
import Application from '../application'
import StreamManager from '../helpers/streammanager'

interface startStreamArgs {
    type: string;
    target: string;
}

interface sendSdpArgs {
    sessionId: string;
    sdp: any;
}

interface sendIceArgs {
    sessionId: string;
    ice: any;
}
interface sendKeepaliveArgs {
    sessionId: string;
}
interface stopStreamArgs {
    sessionId: string;
}
interface getPlayerStateArgs {
    sessionId: string;
}
interface logIceRouteArgs {
    state: string;
    summary: string;
    route: any;
}

export default class IpcStreaming extends IpcBase {

    _streamManager:StreamManager

    constructor(application:Application){
        super(application)

        this._streamManager = new StreamManager(application)
    }

    startStream(args:startStreamArgs){

        if(args.type === 'home'){
            this._application._ipc._channels.consoles._consolesLastUpdate = 0
        } else {
            const title = this._application._ipc._channels.xCloud._titleManager.findTitle(args.target)
            if(title?.hasEntitlement === false){
                const error = new Error('User is not entitled to stream this title')
                error.name = 'NoEntitlement'
                return Promise.reject(error)
            }
            this._application._ipc._channels.xCloud._recentTitlesLastUpdate = 0
        }

        return this._streamManager.startStream(args.type, args.target)
    }

    stopStream(args:stopStreamArgs){
        return this._streamManager.stopStream(args.sessionId)
    }

    sendSdp(args:sendSdpArgs){
        return this._streamManager.sendSdp(args.sessionId, args.sdp)
    }

    sendChatSdp(args:sendSdpArgs){
        return this._streamManager.sendChatSdp(args.sessionId, args.sdp)
    }

    // Remote Play diagnostics: the network route WebRTC picked (see renderer/lib/iceroute.ts).
    // Printed to stdout so it shows when Greenlight is started from a terminal.
    logIceRoute(args:logIceRouteArgs){
        console.log('[RemotePlay] ICE '+args.state+': '+args.summary, JSON.stringify(args.route))
        return Promise.resolve({})
    }

    sendIce(args:sendIceArgs){
        return this._streamManager.sendIce(args.sessionId, args.ice)
    }

    sendKeepalive(args:sendKeepaliveArgs){
        return this._streamManager.sendKeepalive(args.sessionId)
    }

    getPlayerState(args:getPlayerStateArgs){
        return new Promise((resolve) => {
            resolve(this._streamManager.getSession(args.sessionId))
        })
    }

    activeSessions(){
        return this._streamManager.getActiveSessions()
    }

}
