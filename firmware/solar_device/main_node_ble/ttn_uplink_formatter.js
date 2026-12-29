// Optional TTN formatter. SBMS validates and decodes the signed raw FPort 30
// payload itself; do not map a bridge's children into its own telemetry.
function decodeUplink(input) {
    if (input.fPort === 30 && input.bytes.length === 27
        && [0xB1, 0xB2, 0xB3, 0xB4, 0xB5, 0xB6].indexOf(input.bytes[0]) !== -1) {
        return {data:{bridge_frame:true}};
    }
    // Solar bridges also send their own DS18B20 channels as Cayenne LPP.
    if (input.fPort === 1) {
        var data = {};
        if (!input.bytes.length || input.bytes.length % 4 !== 0) return {errors:['Invalid bridge temperature payload.']};
        for (var i = 0; i < input.bytes.length; i += 4) {
            var channel = input.bytes[i];
            if ((channel !== 1 && channel !== 2) || input.bytes[i + 1] !== 0x67) return {errors:['Unknown bridge temperature channel/type.']};
            var value = (input.bytes[i + 2] << 8) | input.bytes[i + 3];
            data['temperature_' + channel] = (value & 0x8000 ? value - 65536 : value) / 10;
        }
        return {data:data};
    }
    if (input.fPort === 32 && input.bytes.length === 1 && input.bytes[0] === 0xB1) {
        return {data:{bridge_heartbeat:true}};
    }
    if (input.fPort === 10) return {data:{}};
    return {data:{},warnings:['Unknown bridge frame; inspect raw payload.']};
}
