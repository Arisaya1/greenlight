import { Address6 } from 'ip-address'

// Remote Play (xHome) ICE candidate handling.
//
// The console's own ICE candidates (GET /v5/sessions/home/{id}/ice) usually only
// contain its LAN address and a Teredo IPv6 address. Neither is reachable from
// outside the home network on a typical IPv4-only client, which is why streaming
// only worked on the LAN.
//
// The xbox.com web player fixes this by also calling
// GET /v5/sessions/home/{id}/configuration. Its `serverDetails` block carries the
// console's public address(es) as seen by the Xbox servers
// (ipAddress/port, ipV4Address/ipV4Port, ipV6Address/ipV6Port). Those are added as
// extra remote candidates (on the reported port and on 9002, the default Remote
// Play port), so the browser can punch through the home router's NAT.
//
// This module mirrors that behaviour, and keeps the older Teredo decoding as an
// additional fallback.

export interface IceCandidate {
    candidate: string;
    messageType?: string;
    sdpMLineIndex: string | number;
    sdpMid: string;
}

export interface ConsoleServerDetails {
    ipAddress?: string;
    port?: number;
    ipV4Address?: string;
    ipV4Port?: number;
    ipV6Address?: string;
    ipV6Port?: number;
    [key: string]: any;
}

/** ip -> list of ports */
export type ConsoleAddresses = Record<string, number[]>

export const DEFAULT_REMOTE_PLAY_PORT = 9002

const END_OF_CANDIDATES = 'a=end-of-candidates'
const CANDIDATE_PATTERN = /^a=candidate:(\S+) (\d+) (UDP|TCP) (\d+) (\S+) (\d+) (.*)$/i

function addAddress(addrs: ConsoleAddresses, ip: string | undefined, port: number | undefined){
    if(!ip){ return }
    const ports = addrs[ip] ?? []
    for(const p of [port, DEFAULT_REMOTE_PLAY_PORT]){
        if(typeof p === 'number' && p > 0 && p < 65536 && !ports.includes(p)){
            ports.push(p)
        }
    }
    addrs[ip] = ports
}

/** Extract console addresses from the /configuration response, like the web player does. */
export function consoleAddressesFromConfiguration(configuration: { serverDetails?: ConsoleServerDetails } | undefined): ConsoleAddresses {
    const addrs: ConsoleAddresses = {}
    const details = configuration?.serverDetails
    if(!details){ return addrs }

    addAddress(addrs, details.ipAddress, details.port)
    addAddress(addrs, details.ipV4Address, details.ipV4Port)
    addAddress(addrs, details.ipV6Address, details.ipV6Port)

    return addrs
}

/** Decode Teredo (2001:0::/32) candidates into the console's public IPv4 + mapped port. */
export function consoleAddressesFromTeredo(candidates: IceCandidate[]): ConsoleAddresses {
    const addrs: ConsoleAddresses = {}
    for(const item of candidates){
        const match = CANDIDATE_PATTERN.exec(item.candidate ?? '')
        if(!match){ continue }
        const ip = match[5]
        if(!ip.toLowerCase().startsWith('2001:0:') && !ip.toLowerCase().startsWith('2001:0000:')){ continue }

        try {
            const teredo = new Address6(ip).inspectTeredo()
            addAddress(addrs, teredo.client4, parseInt(teredo.udpPort, 10))
        } catch {
            // Not a valid Teredo address; ignore.
        }
    }
    return addrs
}

function mergeAddresses(...sources: ConsoleAddresses[]): ConsoleAddresses {
    const merged: ConsoleAddresses = {}
    for(const source of sources){
        for(const ip in source){
            for(const port of source[ip]){
                addAddress(merged, ip, port)
            }
        }
    }
    return merged
}

/**
 * Build the final remote candidate list: the console's own candidates first (unchanged
 * priorities), then host candidates for every public console address we know about,
 * then a single end-of-candidates marker.
 */
export function buildRemoteCandidates(consoleCandidates: IceCandidate[], configuration?: { serverDetails?: ConsoleServerDetails }): IceCandidate[] {
    const sdpMLineIndex = consoleCandidates.find(c => c.candidate !== END_OF_CANDIDATES)?.sdpMLineIndex ?? '0'
    const sdpMid = consoleCandidates.find(c => c.candidate !== END_OF_CANDIDATES)?.sdpMid ?? '0'

    const result: IceCandidate[] = []
    const seen = new Set<string>()
    let maxFoundation = 0

    for(const item of consoleCandidates){
        if(!item.candidate || item.candidate === END_OF_CANDIDATES){ continue }
        const match = CANDIDATE_PATTERN.exec(item.candidate)
        if(match){
            seen.add(match[5].toLowerCase() + ' ' + match[6])
            const foundation = parseInt(match[1], 10)
            if(!isNaN(foundation)){ maxFoundation = Math.max(maxFoundation, foundation) }
        }
        result.push(item)
    }

    const extra = mergeAddresses(
        consoleAddressesFromConfiguration(configuration),
        consoleAddressesFromTeredo(consoleCandidates),
    )

    let foundation = Math.max(maxFoundation, 10)
    for(const ip in extra){
        for(const port of extra[ip]){
            const key = ip.toLowerCase() + ' ' + port
            if(seen.has(key)){ continue }
            seen.add(key)
            foundation++
            result.push({
                candidate: `a=candidate:${foundation} 1 UDP 1 ${ip} ${port} typ host`,
                messageType: 'iceCandidate',
                sdpMLineIndex,
                sdpMid,
            })
        }
    }

    result.push({
        candidate: END_OF_CANDIDATES,
        messageType: 'iceCandidate',
        sdpMLineIndex,
        sdpMid,
    })

    return result
}
