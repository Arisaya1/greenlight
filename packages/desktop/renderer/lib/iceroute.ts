// Remote Play diagnostics: which network route did WebRTC end up using?
//
// When Remote Play works in Chrome but not in Greenlight (or the other way round), the
// quickest way to see why is to compare the selected ICE candidate pair. Chrome shows it
// in chrome://webrtc-internals; this logs the same thing from Greenlight.

export interface IceEndpoint {
    candidateType?: string; // host | srflx | prflx | relay
    address?: string;
    port?: number;
    protocol?: string;
}

export interface IceRoute {
    local?: IceEndpoint;
    remote?: IceEndpoint;
    summary: string;
}

const PRIVATE_V4 = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./]
// 100.64.0.0/10: carrier-grade NAT (Starlink, mobile networks)
const CGNAT_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./

export function addressKind(address?: string): 'ipv6' | 'teredo' | 'private-ipv4' | 'cgnat-ipv4' | 'public-ipv4' | 'mdns' | 'unknown' {
    if(!address){ return 'unknown' }
    const a = address.toLowerCase()
    if(a.endsWith('.local')){ return 'mdns' }
    if(a.includes(':')){
        return (a.startsWith('2001:0:') || a.startsWith('2001:0000:')) ? 'teredo' : 'ipv6'
    }
    if(CGNAT_V4.test(a)){ return 'cgnat-ipv4' }
    return PRIVATE_V4.some(r => r.test(a)) ? 'private-ipv4' : 'public-ipv4'
}

function endpoint(report: any): IceEndpoint | undefined {
    if(!report){ return undefined }
    return {
        candidateType: report.candidateType,
        address: report.address ?? report.ip,
        port: report.port,
        protocol: report.protocol,
    }
}

/** Pick the selected candidate pair out of an RTCStatsReport (or any Map-like of reports). */
export function selectedIceRoute(stats: { forEach: (cb: (report: any) => void) => void; get?: (id: string) => any }): IceRoute {
    const byId = new Map<string, any>()
    stats.forEach((r: any) => byId.set(r.id, r))

    let pair: any
    byId.forEach((r) => {
        if(r.type === 'transport' && r.selectedCandidatePairId){ pair = byId.get(r.selectedCandidatePairId) }
    })
    if(!pair){
        byId.forEach((r) => {
            if(r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded'))){ pair = pair ?? r }
        })
    }
    if(!pair){ return { summary: 'no selected candidate pair' } }

    const local = endpoint(byId.get(pair.localCandidateId))
    const remote = endpoint(byId.get(pair.remoteCandidateId))
    return { local, remote, summary: describeRoute(local, remote) }
}

export function describeRoute(local?: IceEndpoint, remote?: IceEndpoint): string {
    if(local?.candidateType === 'relay' || remote?.candidateType === 'relay'){
        return 'relayed through a TURN server'
    }
    const kind = addressKind(remote?.address)
    switch(kind){
    case 'ipv6': return 'direct over IPv6'
    case 'teredo': return 'direct over Teredo IPv6'
    case 'private-ipv4': return 'direct on the local network'
    case 'cgnat-ipv4': return 'direct to a carrier-grade NAT address'
    case 'public-ipv4': return 'direct over IPv4 to the console\'s public address'
    default: return remote?.candidateType === 'prflx'
        ? 'direct; the console reached us first (peer-reflexive)'
        : 'unknown route'
    }
}

/** Log the route once the connection settles. Safe to call with an undefined pc. */
export function watchIceRoute(pc: RTCPeerConnection | undefined, log: (message: string, route: IceRoute, state: string) => void = (m, r) => console.log(m, r)){
    if(pc === undefined){ return }
    const report = (state: string) => {
        pc.getStats().then((stats) => {
            const route = selectedIceRoute(stats as any)
            log('[RemotePlay] ICE '+state+': '+route.summary, route, state)
        }).catch(() => { /* stats not available */ })
    }
    pc.addEventListener('iceconnectionstatechange', () => {
        if(pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'failed'){
            report(pc.iceConnectionState)
        }
    })
}
