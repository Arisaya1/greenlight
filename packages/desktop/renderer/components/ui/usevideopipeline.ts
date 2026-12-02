import React from 'react'
import { Upscaler, UpscalerSettings, UpscalerStatus, EMPTY_STATUS, loadSettings, saveSettings } from '../../lib/upscaler/upscaler'
import { HdrSettings, loadHdrSettings, saveHdrSettings, clampHdr } from '../../lib/hdr/hdr'

export interface VideoPipeline {
    upscale: UpscalerSettings
    hdr: HdrSettings
    status: UpscalerStatus | null
    updateUpscale: (patch: Partial<UpscalerSettings>) => void
    updateHdr: (patch: Partial<HdrSettings>) => void
}

// Owns the WebGL pipeline drawn over the stream <video> (upscaler + HDR). Finds the
// video on its own and reattaches if xbox-xcloud-player replaces the element.
export default function useVideoPipeline(): VideoPipeline {
    const [upscale, setUpscale] = React.useState<UpscalerSettings>(loadSettings)
    const [hdr, setHdr] = React.useState<HdrSettings>(loadHdrSettings)
    const [status, setStatus] = React.useState<UpscalerStatus | null>(null)
    const pipeline = React.useRef<Upscaler | null>(null)
    const videoRef = React.useRef<HTMLVideoElement | null>(null)
    const latest = React.useRef({ upscale, hdr })
    latest.current = { upscale, hdr }

    const create = React.useCallback((v: HTMLVideoElement) => {
        pipeline.current?.destroy()
        pipeline.current = null
        try {
            const p = new Upscaler(v, latest.current.upscale, latest.current.hdr)
            p.onStatus = setStatus
            pipeline.current = p
        } catch (e) {
            console.error('[upscaler] init failed', e)
            setStatus({ ...EMPTY_STATUS, error: String(e && e.message || e) })
        }
    }, [])

    React.useEffect(() => {
        const attach = () => {
            const v = document.querySelector('#streamComponent video') as HTMLVideoElement | null
            if (v === videoRef.current) return
            videoRef.current = v
            if (v) create(v)
            else {
                pipeline.current?.destroy()
                pipeline.current = null
            }
        }
        attach()
        const iv = setInterval(attach, 1000)
        return () => {
            clearInterval(iv)
            pipeline.current?.destroy()
            pipeline.current = null
            videoRef.current = null
        }
    }, [create])

    const updateUpscale = (patch: Partial<UpscalerSettings>) => {
        const next = { ...latest.current.upscale, ...patch }
        latest.current.upscale = next
        setUpscale(next)
        saveSettings(next)
        pipeline.current?.apply(next)
    }

    const updateHdr = (patch: Partial<HdrSettings>) => {
        const next = clampHdr({ ...latest.current.hdr, ...patch })
        latest.current.hdr = next
        setHdr(next)
        saveHdrSettings(next)
        const p = pipeline.current
        if (p && p.needsRecreate(next) && videoRef.current) create(videoRef.current)
        else p?.applyHdr(next)
    }

    return { upscale, hdr, status, updateUpscale, updateHdr }
}
