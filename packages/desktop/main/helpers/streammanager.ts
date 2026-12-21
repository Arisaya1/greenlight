import type Application from '../application'
import type xCloudApi from './xcloudapi'
import type { playResult } from './xcloudapi'

interface streamSession {
    id: string;
    target: string;
    path: string;
    type: string|'home'|'cloud';
    state?: string;
    waitingTimes?: any;
    playerState: string|'pending'|'started'|'queued'|'failed';
    errorDetails?: {
        code;
        message;
    };
}

// Remote Play: the /configuration response (holds the console's public address).
// Kept out of streamSession on purpose: the session object is sent to the renderer
// over IPC (getPlayerState / activeSessions), and a Promise can't be serialized.
// Storing it there made every getPlayerState reply fail ("Failed to serialize
// arguments") once the session was Provisioned, so no stream ever started.
interface remotePlayConfiguration {
    value?: any;
    promise?: Promise<any>;
}

const CONFIGURATION_TIMEOUT_MS = 5000

export default class StreamManager {

    _application:Application

    _sessions = {}
    _configurations:Record<string, remotePlayConfiguration> = {}
    
    constructor(application){
        this._application = application
    }

    getApi(type):xCloudApi{
        if(type === 'home'){
            return this._application._xHomeApi
        } else {
            return this._application._xCloudApi
        }
    }

    getSession(sessionId:string):streamSession {
        return this._sessions[sessionId]
    }

    startStream(type:string|'home'|'cloud', target){
        return new Promise((resolve, reject) => {
            this.getApi(type).startStream(target).then((playResult:playResult) => {
            // this._application._xCloudApi.startStream(type, target).then((playResult) => {
                console.log('Streammanager - startStream:', playResult)

                const sessionId = playResult.sessionPath.split('/')[3]

                const streamSession:streamSession = {
                    id: sessionId,
                    target: target,
                    path: playResult.sessionPath,
                    type: type,
                    playerState: 'pending',
                }
                this._sessions[sessionId] = streamSession
                this.monitorSession(sessionId)

                resolve(sessionId)
            }).catch((error) => {
                reject(error)
            })
        })
    }

    stopStream(sessionId){
        return new Promise((resolve, reject) => {
            const session = this.getSession(sessionId)
            if(session === undefined){
                reject('Session not found: '+sessionId)
                return
            }

            this.getApi(session.type).stopStream(sessionId).then((result) => {
                console.log('Current sessions:', this._sessions)
                delete this._sessions[sessionId]
                delete this._configurations[sessionId]
                console.log('new sessions:', this._sessions)

                resolve(result)
            }).catch((error) => {
                reject(error)
            })
        })
    }

    sendSdp(sessionId:string, sdp:any){
        return new Promise((resolve, reject) => {
            const session = this.getSession(sessionId)
            if(session === undefined){
                reject('Session not found: '+sessionId)
                return
            }

            this.getApi(session.type).sendSdp(sessionId, sdp).then((result) => {

                resolve(result)
            }).catch((error) => {
                reject(error)
            })
        })
    }

    sendChatSdp(sessionId:string, sdp:any){
        return new Promise((resolve, reject) => {
            const session = this.getSession(sessionId)
            if(session === undefined){
                reject('Session not found: '+sessionId)
                return
            }

            this.getApi(session.type).sendChatSdp(sessionId, sdp).then((result) => {

                resolve(result)
            }).catch((error) => {
                reject(error)
            })
        })
    }

    // Fetch (once) the Remote Play configuration for a home session. This is what the
    // xbox.com web player uses to learn the console's public IP/port. Never rejects:
    // on error or timeout it resolves undefined and we fall back to the old behaviour.
    getConfiguration(sessionId:string):Promise<any> {
        const session = this.getSession(sessionId)
        if(session === undefined || session.type !== 'home'){
            return Promise.resolve(undefined)
        }
        const cached = this._configurations[sessionId] ?? (this._configurations[sessionId] = {})
        if(cached.value !== undefined){
            return Promise.resolve(cached.value)
        }

        if(cached.promise === undefined){
            const request = this.getApi(session.type).getConfiguration(sessionId).then((configuration:any) => {
                // console.log as well as the debug logger, which is silent unless DEBUG is set
                console.log('StreamManager - Remote Play configuration serverDetails:', JSON.stringify(configuration?.serverDetails))
                cached.value = configuration
                return configuration
            }).catch((error) => {
                console.log('StreamManager - Failed to get Remote Play configuration:', JSON.stringify(error))
                cached.promise = undefined
                return undefined
            })
            const timeout = new Promise((resolve) => setTimeout(() => {
                if(cached.value === undefined){ console.log('StreamManager - Remote Play configuration: no answer within '+CONFIGURATION_TIMEOUT_MS+' ms, continuing without it') }
                resolve(undefined)
            }, CONFIGURATION_TIMEOUT_MS))
            cached.promise = Promise.race([request, timeout])
        }

        return cached.promise
    }

    sendIce(sessionId:string, ice:any){
        return new Promise((resolve, reject) => {
            const session = this.getSession(sessionId)
            if(session === undefined){
                reject('Session not found: '+sessionId)
                return
            }

            this.getConfiguration(sessionId).then((configuration) => {
                return this.getApi(session.type).sendIce(sessionId, ice, configuration)
            }).then((result) => {

                resolve(result)
            }).catch((error) => {
                reject(error)
            })
        })
    }

    sendKeepalive(sessionId:string){
        return new Promise((resolve, reject) => {
            const session = this.getSession(sessionId)
            if(session === undefined){
                reject('Session not found: '+sessionId)
                return
            }

            this.getApi(session.type).sendKeepalive(sessionId).then((result) => {
                resolve(result)
            }).catch((error) => {
                reject(error)
            })
        })
    }

    monitorSession(sessionId){
        setTimeout(() => {
            this._application.log('StreamManager', 'monitorSession('+sessionId+') checking state')

            const session = this.getSession(sessionId)
            if(session === undefined){
                this._application.log('StreamManager', 'monitorSession('+sessionId+') session not found')
                return
            }
            this.getApi(this.getSession(sessionId).type).getStreamState(sessionId).then((result:any) => {
                console.log('Streammanager - state:', result)

                this.getSession(sessionId).state = result.state

                if(result.state === 'Provisioned'){
                    this.getSession(sessionId).playerState = 'started'

                    // Prefetch the console's public address for Remote Play
                    this.getConfiguration(sessionId)

                } else if(result.state === 'Provisioning'){
                    // Lets loop again
                    this.monitorSession(sessionId)

                } else if(result.state === 'ReadyToConnect'){
                    // Do MSAL Auth
                    // @TODO: Refresh token if expired?
                    this._application._authentication._msal.getMsalToken().then((msalToken) => {
                        this.getApi(this.getSession(sessionId).type).sendMSALAuth(sessionId, msalToken.data.lpt).then(() => {
                            this.monitorSession(sessionId)

                        }).catch((error) => {
                            console.log('MSAL AUTH Error:', error)
                            alert('MSAL AUTH Error:'+ error)
                        })
                    }).catch((error) => {
                        console.log('MSAL AUTH Error:', error)
                        alert('MSAL AUTH Error:'+ error)
                    })

                } else if(result.state === 'WaitingForResources'){
                    // Do Queue logic
                    if(this.getSession(sessionId).waitingTimes === undefined){
                        this.getApi(this.getSession(sessionId).type).getWaitingTimes(this.getSession(sessionId).target).then((waitingTimes) => {
                            this.getSession(sessionId).waitingTimes = waitingTimes
                            this.getSession(sessionId).playerState = 'queued'

                        })
                    }
                    
                    this.monitorSession(sessionId)

                } else if(result.state === 'Failed'){
                    this.getSession(sessionId).errorDetails = result.errorDetails
                    this.getSession(sessionId).playerState = 'failed'

                } else {
                    
                    console.log('Unknown state:', result)
                }

            }).catch((error) => {
                console.log('Streammanager - error checking state:', sessionId, error)

                if(error.status === 404){
                    this._application.log('StreamManager', 'Session not found on server. Removing session...')
                    delete this._sessions[sessionId]
                    delete this._configurations[sessionId]
                } else {
                    this.monitorSession(sessionId)
                }
            })
        }, 1000)
    }

    getActiveSessions(){
        return new Promise((resolve, reject) => {
            this.getApi('cloud').getActiveSessions().then((result) => {

                console.log('Active sessions:', result)
                resolve(result)
            }).catch((error) => {
                reject(error)
            })
        })
    }
}