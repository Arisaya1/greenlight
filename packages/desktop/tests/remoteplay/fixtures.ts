// Shared fixtures for the Remote Play (xHome) ICE tests.
//
// Addresses come from the documentation ranges (RFC 5737 / RFC 3849), so nothing here is
// a real person's network.
import { Address6 } from 'ip-address'

export interface IceCandidate {
    candidate: string;
    messageType?: string;
    sdpMLineIndex: string | number;
    sdpMid: string;
}

/** Build a Teredo address (RFC 4380) that encodes the given public IPv4 address and UDP port. */
export function teredoAddress(serverIpv4: string, clientIpv4: string, clientPort: number): string {
    const hex4 = (ip: string) => ip.split('.').map(n => parseInt(n, 10))
    const s = hex4(serverIpv4)
    const c = hex4(clientIpv4).map(n => n ^ 0xff)
    const port = (clientPort ^ 0xffff) & 0xffff
    const h = (a: number, b: number) => ((a << 8) | b).toString(16).padStart(4, '0')
    const address = [
        '2001', '0000',
        h(s[0], s[1]), h(s[2], s[3]),
        '8000',
        port.toString(16).padStart(4, '0'),
        h(c[0], c[1]), h(c[2], c[3]),
    ].join(':')
    // Normalise to the compressed form the console sends (e.g. 2001:0:...)
    return new Address6(address).correctForm()
}

export function candidate(ip: string, port: number, opts: { foundation?: number; priority?: number; type?: string } = {}): IceCandidate {
    const { foundation = 1, priority = 2130706431, type = 'host' } = opts
    return {
        candidate: `a=candidate:${foundation} 1 UDP ${priority} ${ip} ${port} typ ${type} `,
        messageType: 'iceCandidate',
        sdpMLineIndex: '0',
        sdpMid: '0',
    }
}

export const END: IceCandidate = { candidate: 'a=end-of-candidates', messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' }

/**
 * The candidate list Greenlight built before PR #8 (copied from
 * main/helpers/xcloudapi.ts sendIce() at 079fba1). Kept here so the tests can show
 * what the console's candidates looked like to the old app.
 */
export function legacyRemoteCandidates(exchangeIce: IceCandidate[]): IceCandidate[] {
    const computedCandidates: IceCandidate[] = []
    for(const candidate in exchangeIce){
        const candidateAddress = exchangeIce[candidate].candidate.split(' ')
        if(candidateAddress.length > 4 && candidateAddress[4].substr(0, 4) === '2001'){
            const address = new Address6(candidateAddress[4])
            const teredo = address.inspectTeredo()
            computedCandidates.push({
                candidate: 'a=candidate:10 1 UDP 1 '+teredo.client4+' 9002 typ host ',
                messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0',
            })
            computedCandidates.push({
                candidate: 'a=candidate:11 1 UDP 1 '+teredo.client4+' '+teredo.udpPort+' typ host ',
                messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0',
            })
        }
        computedCandidates.push(exchangeIce[candidate])
    }
    return computedCandidates
}

/** "ip port" pairs a list of candidates offers, ignoring end-of-candidates. */
export function endpoints(list: IceCandidate[]): string[] {
    return list
        .filter(c => c.candidate && c.candidate !== 'a=end-of-candidates')
        .map(c => { const p = c.candidate.split(' '); return p[4] + ' ' + p[5] })
}
