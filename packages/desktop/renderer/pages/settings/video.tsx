import React from 'react'
import Head from 'next/head'
import SettingsSidebar from '../../components/settings/sidebar'
import Card from '../../components/ui/card'
import Ipc from '../../lib/ipc'
import { useSettings } from '../../context/userContext'
import { useTranslation } from 'react-i18next'


function SettingsVideo() {
    const { settings, setSettings} = useSettings()
    const { t } = useTranslation()

    React.useEffect(() => {
    //
    })

    function setVideoSize(e){
        setSettings({
            ...settings,
            video_size: e,
        })
    }

    function forceLowResolution(){
        Ipc.send('settings', 'setLowResolution').then(() => {
            console.log('Resizing main window...')
            setSettings({
                ...settings,
                app_lowresolution: (!settings.app_lowresolution),
            })
        })
    }

    const isLinux = typeof navigator !== 'undefined' && /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)

    // GPU flags are read when the app starts, so these offer a restart
    function setRestartSetting(patch){
        setSettings({ ...settings, ...patch })
        if (confirm(t('settings.videoAudio.restartConfirm', 'This takes effect after a restart. Restart Greenlight now?'))) {
            setTimeout(() => Ipc.send('app', 'restart'), 300)
        }
    }

    function setAudioEnabled(){
        setSettings({
            ...settings,
            audio_enabled: (!settings.audio_enabled),
        })
    }

    function setVideoEnabled(){
        setSettings({
            ...settings,
            video_enabled: (!settings.video_enabled),
        })
    }

    return (
        <React.Fragment>
            <Head>
                <title>Greenlight - {t('settings.videoAudio.pageTitle')}</title>
            </Head>

            <SettingsSidebar>
                <Card>
                    <h1>{t('settings.videoAudio.title')}</h1>

                    <p>
                        <label>{t('settings.videoAudio.disableVideoLabel')}</label>
                        <label style={{ minWidth: 0 }}>
                            <input type='checkbox' onChange={ setVideoEnabled } checked={!settings.video_enabled} />&nbsp; ({ !settings.video_enabled ? t('settings.videoAudio.enabledLabel') : t('settings.videoAudio.disabledLabel')})
                        </label>
                    </p>

                    <p>
                        <label>{t('settings.videoAudio.aspectSizeLabel')}</label>
                        <select value={ settings.video_size } onChange={(e) => {
                            setVideoSize(e.target.value)
                        }}>
                            <option value='default'>{t('settings.videoAudio.aspectSizeValueDefault')}</option>
                            <option value='stretch'>{t('settings.videoAudio.aspectSizeValueStretch')}</option>
                            <option value='zoom'>{t('settings.videoAudio.aspectSizeValueZoom')}</option>
                        </select>
                    </p>

                    <p>
                        <label>{t('settings.videoAudio.forceLowResLabel')}</label>
                        <label style={{ minWidth: 0 }}>
                            <input type='checkbox' onChange={ forceLowResolution } checked={settings.app_lowresolution} />&nbsp; ({ settings.app_lowresolution ? t('settings.videoAudio.enabledLabel') : t('settings.videoAudio.disabledLabel')})
                        </label><br />
                        <small>{t('settings.videoAudio.forceLowResDescription')}</small>
                    </p>
                </Card>

                <Card>
                    <h1>{t('settings.videoAudio.pacingTitle', 'Frame pacing')}</h1>

                    <p>
                        <label>{t('settings.videoAudio.vsyncLabel', 'VSync')}</label>
                        <label style={{ minWidth: 0 }}>
                            <input type='checkbox' onChange={() => setRestartSetting({ video_vsync: settings.video_vsync === false })} checked={settings.video_vsync !== false} />&nbsp; ({ settings.video_vsync !== false ? t('settings.videoAudio.enabledLabel') : t('settings.videoAudio.disabledLabel')})
                        </label><br />
                        <small>{t('settings.videoAudio.vsyncDescription', 'On: frames are shown on the display\'s refresh, no tearing. Off: frames are shown as soon as they are ready. Turn it off with a G-Sync/FreeSync display in fullscreen so the refresh follows the stream; without one, off only adds tearing. Needs a restart.')}</small>
                    </p>

                    <p>
                        <label>{t('settings.videoAudio.jitterBufferLabel', 'Smoothing buffer')}</label>
                        <select value={ settings.video_jitter_buffer_ms || 0 } onChange={(e) => setSettings({ ...settings, video_jitter_buffer_ms: parseInt(e.target.value) })}>
                            <option value={0}>{t('settings.videoAudio.jitterBufferOff', 'Off (lowest latency)')}</option>
                            <option value={16}>16 ms</option>
                            <option value={33}>33 ms</option>
                            <option value={50}>50 ms</option>
                            <option value={100}>100 ms</option>
                        </select><br />
                        <small>{t('settings.videoAudio.jitterBufferDescription', 'Holds frames a little longer so they come out at an even rate when the network delivers them unevenly. Adds exactly this much input latency. Use the Frame times overlay (stopwatch on the stream bar) to see whether the network is the cause.')}</small>
                    </p>

                    { isLinux && (
                        <p>
                            <label>{t('settings.videoAudio.vaapiLabel', 'Hardware video decoding (VA-API)')}</label>
                            <label style={{ minWidth: 0 }}>
                                <input type='checkbox' onChange={() => setRestartSetting({ video_vaapi: !settings.video_vaapi })} checked={settings.video_vaapi === true} />&nbsp; ({ settings.video_vaapi ? t('settings.videoAudio.enabledLabel') : t('settings.videoAudio.disabledLabel')})
                            </label><br />
                            <small>{t('settings.videoAudio.vaapiDescription', 'On Linux the stream is decoded on the CPU unless this is on, which causes stalls of 30-70 ms. If video goes black or corrupt after turning it on, your GPU driver does not support it: turn it off again. Needs a restart.')}</small>
                        </p>
                    )}
                </Card>

                <Card>
                    <h1>{t('settings.videoAudio.audioTitle')}</h1>

                    <p>
                        <label>{t('settings.videoAudio.disableAudioLabel')}</label>
                        <label style={{ minWidth: 0 }}>
                            <input type='checkbox' onChange={ setAudioEnabled } checked={!settings.audio_enabled} />&nbsp; ({ !settings.audio_enabled ? t('settings.videoAudio.enabledLabel') : t('settings.videoAudio.disabledLabel')})
                        </label>
                    </p>
                </Card>
            </SettingsSidebar>


        </React.Fragment>
    )
}

export default SettingsVideo
