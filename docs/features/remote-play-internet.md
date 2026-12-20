# Remote Play over the internet

Remote Play used to work only when Greenlight and the console were on the same
network. On xbox.com/play, Chrome and Chromium can connect to the same console from far
away. This page explains what the web player does differently and how Greenlight now
does the same.

## How a Remote Play connection is set up

1. `POST /v5/sessions/home/play` starts a session for the console.
2. The app polls `/state` until the session is `Provisioned`. On `ReadyToConnect` it sends the MSAL token to `/connect`.
3. SDP offer and answer go through `/sdp`.
4. ICE candidates are exchanged once through `/ice`: the app POSTs its own candidates and GETs the console's.
5. WebRTC then tries every pair of client and console candidates until one of them answers.

Step 4 is where remote connections failed.

## What the web player does that Greenlight didn't

### 1. It asks for the console's public address (`/configuration`)

Before connecting, the web player calls

```
GET /v5/sessions/home/{sessionId}/configuration
```

The `serverDetails` object in the response contains the console's addresses **as the
Xbox servers see them**: its public IP and port.

```json
"serverDetails": {
  "ipAddress": "203.0.113.7",   "port": 51234,
  "ipV4Address": "203.0.113.7", "ipV4Port": 51234,
  "ipV6Address": null,          "ipV6Port": 0
}
```

The candidates the console sends itself are usually only its **LAN address** (for
example `192.168.1.50`) and a **Teredo IPv6** address. A client outside the home network
can't reach the LAN address. A normal IPv4-only client can't use the Teredo address
either. The public address from `serverDetails` is what gets the connection through the home
router's NAT: it is added as a host candidate on the reported port and on `9002`, the
default Remote Play port.

Greenlight never called `/configuration`, so it never had these candidates.

How we know: the Better xCloud userscript hooks the web player's own requests, so it
shows which endpoints the player calls, `/configuration` among them. Better xCloud reads
`serverDetails` from that response and adds the addresses to the `/ice` answer as
`typ host` candidates on the given port and on 9002. Greenlight now does the same. The
official player's minified code was not inspected directly, because xbox.com could not
be reached from the environment this was written in.

### 2. It sends its own candidates after STUN gathering has finished

The console also needs to know the **client's** public address. The client finds it out
by asking a STUN server, which produces `srflx` (server-reflexive) candidates. That
takes some time. Greenlight read its candidate list right after the SDP answer arrived,
so the STUN results were often not in it yet. The console then only got our private LAN
address. On the LAN that is fine; from far away it isn't.

## What changed in Greenlight

| File | Change |
| --- | --- |
| `main/helpers/remoteice.ts` | New. Builds the final remote candidate list: the console's own candidates, plus a host candidate for every public address from `/configuration` and from the decoded Teredo address, each on its own port and on 9002. Duplicates are removed and the list ends with a single `a=end-of-candidates`. |
| `main/helpers/xcloudapi.ts` | Adds `getConfiguration()`. `sendIce()` now uses `buildRemoteCandidates()`. |
| `main/helpers/streammanager.ts` | Fetches `/configuration` once a home session is `Provisioned`. If the request fails or takes longer than 5 s, it falls back to the old behaviour. |
| `renderer/pages/stream/[serverid].tsx` | Waits for ICE gathering to complete, up to 3 s, before sending the local candidates. |

## Tests

`yarn desktop test:remoteplay` runs three files in `packages/desktop/tests/remoteplay/`:

* `remoteice.test.ts`: unit tests for the candidate list. They include a copy of the old
  (pre-PR) candidate code, so each test shows the old list next to the new one.
* `iceroute.test.ts`: unit tests for the route logger below.
* `remoteplay.e2e.test.mjs`: real Chromium WebRTC (Electron, the same engine Greenlight
  ships) connecting to a simulated console (a [werift](https://github.com/shinyoshiaki/werift-webrtc)
  peer). The console's own candidate is rewritten to an address nobody can reach, like a
  LAN address seen from far away, and the console is not told the client's candidates,
  like a client behind a normal router. Results:

| Scenario | Connects? |
| --- | --- |
| Old code, console without Teredo | No |
| PR #8, `/configuration` answered | Yes, through the `serverDetails` address |
| PR #8, `/configuration` failed | No |
| Old code, console with a working Teredo address | Yes (old code already decoded it) |
| PR #8, public address that refuses incoming traffic (like CGNAT) | No |
| Old code, console able to reach the client itself (for example both on IPv6) | Yes, peer-reflexive |

What the tests prove: when the console has no working Teredo address, the old app had no
reachable address for it at all, and PR #8 supplies one. What they can't prove: whether a
real home router or carrier NAT lets that traffic in. That needs a test on a real network.

### Starlink and other carrier-grade NAT

Starlink gives homes a shared IPv4 address behind carrier-grade NAT (CGNAT) plus public
IPv6. The console's Teredo often can't qualify there, which is exactly the case PR #8
adds an address for. Whether the IPv4 address in `serverDetails` then accepts the
connection depends on how the carrier NAT handles UDP hole punching; port forwarding is
not possible behind CGNAT. Public IPv6 on both ends avoids NAT entirely.

## Which route did it use? (compare with Chrome)

Greenlight now logs the route WebRTC picked, as a line starting with
`[RemotePlay] ICE connected:` or `[RemotePlay] ICE failed:`. It's printed in the terminal
when Greenlight is started from one, and in the developer tools console. Possible routes:

* `direct over IPv4 to the console's public address`: the PR #8 / Teredo route.
* `direct over IPv6`: native IPv6 on both ends.
* `relayed through a TURN server`: a relay server carried the stream.
* `direct; the console reached us first (peer-reflexive)`.

To see what Chrome does on the same network, open `chrome://webrtc-internals` in another
tab before starting Remote Play on xbox.com. Open the connection, find the
`candidate-pair` marked as selected (or the "ICE candidate pair" stats with
`state: succeeded`), and read the remote candidate's type and address:

* a public IPv4 address with type `host`: same route as PR #8.
* an IPv6 address: Chrome is using IPv6; check that the network Greenlight runs on has IPv6.
* type `relay`: Chrome goes through Microsoft's relay; PR #8 alone can't match that.

## Troubleshooting

* In the main-process log, look for `Remote Play configuration serverDetails:`. If it
  prints `undefined`, the endpoint didn't answer, and only the Teredo fallback is in use.
* The renderer console logs the full remote candidate list (`xCloudApi - remote ICE
  candidates`). Check that your home's public IP is in it.
* If your router has UPnP turned off and strict NAT, a connection can still fail. On the
  console, **Settings → Network → Network settings** should show the NAT type as Open or
  Moderate.
