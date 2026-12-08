import InputChannel from './xp/package/dist/Channel/Input.js'
import GamepadDriver from './xp/package/dist/Driver/Gamepad.js'
import KeyboardDriver from './xp/package/dist/Driver/Keyboard.js'
import { startLowLatencyInput } from '../../../packages/desktop/renderer/lib/lowlatencyinput.ts'
// Wires the real xbox-xcloud-player 0.2.11 input channel + drivers to a data channel,
// with a stub client object standing in for the rest of the player.
window.makeRealPlayer = (dc, legacy) => {
    const client = {
        _config: { input_legacykeyboard: legacy, input_touch: false },
        getChannel: () => dc,
        getEventBus: () => ({ emit() {} }),
        getChannelProcessor: n => n === 'input' ? input : { sendGamepadAdded() {}, sendGamepadRemoved() {} },
    }
    const input = new InputChannel('input', client)
    client._inputDriver = new GamepadDriver()
    client._keyboardDriver = new KeyboardDriver()
    client._inputDriver.setApplication(client)
    client._inputDriver.start(); client._keyboardDriver.start()
    input.onOpen({}); input.start()
    return { client, input, stop: () => { input.destroy(); client._inputDriver.stop(); client._inputDriver.run = () => {} } }
}
window.startLowLatencyInput = startLowLatencyInput
