// Optional TTN formatter. SBMS validates and decodes the signed raw FPort 30
// payload itself; do not map a bridge's children into its own telemetry.
function decodeUplink(input) {
    if (input.fPort === 30 && input.bytes.length === 27 && input.bytes[0] === 0xB1) {
        return {data:{bridge_frame:true}};
    }
    if (input.fPort === 32 && input.bytes.length === 1 && input.bytes[0] === 0xB1) {
        return {data:{bridge_heartbeat:true}};
    }
    if (input.fPort === 10) return {data:{}};
    return {data:{},warnings:['Unknown bridge frame; inspect raw payload.']};
}
