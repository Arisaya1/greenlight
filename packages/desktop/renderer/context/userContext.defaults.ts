export const defaultSettings = {
    xhome_bitrate: 0,
    xcloud_bitrate: 0,
    xcloud_show_non_entitled: true,
    video_profiles: [],
    preferred_game_language: 'en-US',
    controller_vibration: true,
    video_size: 'default',
    force_region_ip: '',
    input_touch: false,
    input_mousekeyboard: false,
    input_mousekeyboard_config: {
        ArrowLeft: 'DPadLeft',
        ArrowUp: 'DPadUp',
        ArrowRight: 'DPadRight',
        ArrowDown: 'DPadDown',

        Enter: 'A',
        a: 'A',

        Backspace: 'B',
        b: 'B',

        x: 'X',
        y: 'Y',

        '[': 'LeftShoulder',
        ']': 'RightShoulder',

        '-': 'LeftTrigger',
        '=': 'RightTrigger',

        v: 'View',
        m: 'Menu',
        n: 'Nexus',
    },
    input_newgamepad: false,
    // Send controller input the moment it changes instead of on the player's 16 ms timers
    // (see lib/lowlatencyinput.ts). Off = stock xbox-xcloud-player behaviour.
    input_lowlatency: false,
    app_lowresolution: false,

    video_enabled: true,
    // Frame pacing: show stream frames on the console's clock instead of as they arrive.
    // 'off' = stock Chromium; 'auto' / 'smooth' cover 90% / 99% of late frames (see lib/framepacer.ts)
    video_frame_pacing: 'off',
    video_vaapi: false, // Linux: VA-API hardware video decoding (Chromium decodes in software there by default). Needs a restart.
    audio_enabled: true,

    // Linux: run as a native Wayland client with color management so HDR can reach the display (needs restart)
    video_hdr_wayland: false,

    // WebUI
    webui_autostart: false,
    webui_port: 9003,

    // Selected language for i18n
    language: 'en-US',
}
