// shared: canvas source -> WebRTC loopback (sender and receiver in one page)
const sentAt = []
async function loopback(w, h, fps, opts) {
    const src = document.createElement('canvas'); src.width = w; src.height = h
    const g = src.getContext('2d')
    let n = 0
    const draw = () => { // moving content so the encoder has work to do
        n++
        g.fillStyle = `hsl(${n * 7 % 360} 60% 40%)`; g.fillRect(0, 0, w, h)
        g.fillStyle = '#fff'; for (let i = 0; i < 40; i++) g.fillRect((n * 13 + i * 97) % w, (i * 53 + n * 3) % h, 60, 60)
        g.font = '64px monospace'; g.fillText(String(n), 40, 140)
        // frame number as 16 black/white 40x40 squares on the top row, read back on receive
        for (let bit = 0; bit < 16; bit++) { g.fillStyle = (n >> bit) & 1 ? '#fff' : '#000'; g.fillRect(bit * 40, 0, 40, 40) }
        sentAt[n & 0xffff] = performance.now()
    }
    const stream = src.captureStream(0)
    const track = stream.getVideoTracks()[0]
    // opts.jitterMs: hold each frame back 0..jitterMs (uniform) before it is sent,
    // in capture order, the way Wi-Fi bursts delay frames. 0 = steady 60 fps.
    let chain = Promise.resolve()
    const tick = setInterval(() => {
        draw()
        const hold = opts.jitterMs ? Math.random() * opts.jitterMs : 0
        if (!hold) { track.requestFrame(); return }
        // canvas capture takes the canvas as it is when requestFrame runs, so snapshot it
        const snap = src.getContext('2d').getImageData(0, 0, w, h)
        chain = chain.then(() => new Promise(r => setTimeout(() => { g.putImageData(snap, 0, 0); track.requestFrame(); r() }, hold)))
    }, 1000 / fps)

    const a = new RTCPeerConnection(), b = new RTCPeerConnection()
    a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate)
    b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate)
    const tx = a.addTransceiver(track, { direction: 'sendonly', streams: [stream] })
    const p = tx.sender.getParameters(); p.encodings[0].maxBitrate = 15e6; p.degradationPreference = 'maintain-resolution'
    const gotTrack = new Promise(r => b.ontrack = e => r(e))
    await a.setLocalDescription(); await b.setRemoteDescription(a.localDescription)
    await b.setLocalDescription(); await a.setRemoteDescription(b.localDescription)
    await tx.sender.setParameters(p).catch(() => {})
    const ev = await gotTrack
    if (opts.jitterBufferTarget !== undefined) ev.receiver.jitterBufferTarget = opts.jitterBufferTarget
    if (opts.playoutDelayHint !== undefined) ev.receiver.playoutDelayHint = opts.playoutDelayHint
    return { a, b, track: ev.track, stream: ev.streams[0], receiver: ev.receiver, stop: () => { clearInterval(tick); a.close(); b.close() } }
}

