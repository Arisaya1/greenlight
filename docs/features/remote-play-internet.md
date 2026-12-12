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

## Troubleshooting

* In the main-process log, look for `Remote Play configuration serverDetails:`. If it
  prints `undefined`, the endpoint didn't answer, and only the Teredo fallback is in use.
* The renderer console logs the full remote candidate list (`xCloudApi - remote ICE
  candidates`). Check that your home's public IP is in it.
* If your router has UPnP turned off and strict NAT, a connection can still fail. On the
  console, **Settings → Network → Network settings** should show the NAT type as Open or
  Moderate.
