import { createHash, createCipheriv, timingSafeEqual } from 'node:crypto';
import { check as requireValue } from './errors.mjs';
import { env } from './config.mjs';

// Derived DevEUIs depend on this namespace; keep it stable for deployed firmware.
const namespaceOf = () => env('DEVEUI_NAMESPACE', env('TTN_APP_ID', 'smart-building-lora-2'));

export function hex(value,length,name = 'Identity') {
  const clean = String(value || '').replace(/[^a-f0-9]/gi,'').toUpperCase(); requireValue(clean.length === length,`${name} must contain exactly ${length} hexadecimal characters`); return clean;
}
function mask(namespace) { return createHash('sha256').update(namespace.trim().toLowerCase()).digest().subarray(0,8); }
export function deriveDevEui(mac,namespace = namespaceOf()) {
  const clean = hex(mac,12,'chip_mac'); const base = Buffer.from(clean.slice(0,6)+'FFFE'+clean.slice(6),'hex'); const bytes = mask(namespace);
  return Buffer.from(base.map((byte,i) => byte ^ bytes[i])).toString('hex').toUpperCase();
}
export function recoverMac(eui,namespace = namespaceOf()) {
  const base = Buffer.from(hex(eui,16,'dev_eui'),'hex'); const bytes = mask(namespace); const result = Buffer.from(base.map((byte,i) => byte ^ bytes[i]));
  return result.subarray(3,5).equals(Buffer.from('fffe','hex')) ? Buffer.concat([result.subarray(0,3),result.subarray(5)]).toString('hex') : null;
}
export function sanitizeLabel(value) { const text = String(value || '').trim().replace(/\s+/g,' '); return /^[A-Za-z0-9 _.\-/#]{1,48}$/.test(text) ? text : null; }
const xor = (a,b) => Buffer.from(a.map((value,i) => value ^ b[i]));
function aes(key,input) { const cipher = createCipheriv('aes-128-ecb',key,null); cipher.setAutoPadding(false); return Buffer.concat([cipher.update(input),cipher.final()]); }
function doubled(bytes) { const output = Buffer.alloc(16); let carry = 0; for (let i=15;i>=0;i--) { output[i] = ((bytes[i] << 1) | carry) & 255; carry = bytes[i] >> 7; } if (carry) output[15] ^= 0x87; return output; }
export function aesCmac(key,message) {
  requireValue(key.length === 16,'AppKey must be exactly 16 bytes');
  const k1 = doubled(aes(key,Buffer.alloc(16))),k2 = doubled(k1); const complete = message.length > 0 && message.length % 16 === 0;
  const blocks = Math.max(1,Math.ceil(message.length/16)); const last = Buffer.alloc(16); message.copy(last,0,(blocks-1)*16);
  if (!complete) last[message.length % 16] = 0x80;
  let state = Buffer.alloc(16); for (let i=0;i<blocks-1;i++) state = aes(key,xor(state,message.subarray(i*16,(i+1)*16)));
  return aes(key,xor(state,xor(last,complete ? k1:k2)));
}
export function parseJoin(raw) {
  if (raw.length !== 23 || (raw[0] & 0xe0) !== 0) return null;
  return {raw,join_eui:Buffer.from(raw.subarray(1,9)).reverse().toString('hex').toUpperCase(),dev_eui:Buffer.from(raw.subarray(9,17)).reverse().toString('hex').toUpperCase(),dev_nonce:raw.readUInt16LE(17)};
}
export function verifyJoin(join,key) { try { return timingSafeEqual(aesCmac(key,join.raw.subarray(0,19)).subarray(0,4),join.raw.subarray(19)); } catch { return false; } }
