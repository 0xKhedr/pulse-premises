import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { encodeBleCommand, decodeBleAcknowledgment, acknowledgmentMatches, messageChecksum } from '../server/ble-control.mjs';
process.env.BLE_RELAY_KEY = '11'.repeat(32);
const id = '010203040506';
function sign(raw) { createHmac('sha256', Buffer.from(process.env.BLE_RELAY_KEY, 'hex')).update(raw.subarray(0, 16)).digest().subarray(0, 8).copy(raw, 16); return raw.toString('base64'); }
test('BLE interval, sleep and message commands carry signed identity, monotonic sequence and positive durations', () => {
  const raw = Buffer.from(encodeBleCommand(id, 100, { kind: 'interval', interval_seconds: 100000 }), 'base64');
  assert.equal(raw.length, 24); assert.equal(raw[0], 0xc1); assert.equal(raw.readUIntBE(13, 3), 100000);
  assert.equal(raw.readUIntBE(7, 6), 100);
  const expected = createHmac('sha256', Buffer.from(process.env.BLE_RELAY_KEY, 'hex')).update(raw.subarray(0, 16)).digest().subarray(0, 8);
  assert.deepEqual(raw.subarray(16), expected);

  const fast = Buffer.from(encodeBleCommand(id, 101, { kind: 'interval', interval_seconds: 5 }), 'base64');
  assert.equal(fast[0], 0xc1); assert.equal(fast.readUIntBE(13, 3), 5);

  const sleep = Buffer.from(encodeBleCommand(id, 102, { kind: 'sleep', interval_seconds: 43200 }), 'base64');
  assert.equal(sleep.length, 24); assert.equal(sleep[0], 0xc3); assert.equal(sleep.readUIntBE(13, 3), 43200);

  for (const length of [1, 29]) {
    const message = Buffer.from(encodeBleCommand(id, 103, { kind: 'message', message: 'x'.repeat(length) }), 'base64');
    assert.equal(message.length, 22 + length); assert.equal(message[13], length);
  }
  for (const value of [0, -5, 30.5, 0x1000000]) assert.throws(() => encodeBleCommand(id, 1, { kind: 'interval', interval_seconds: value }));
  for (const value of [0, -1, 1.5]) assert.throws(() => encodeBleCommand(id, 1, { kind: 'sleep', interval_seconds: value }));
  assert.throws(() => encodeBleCommand(id, 1, { kind: 'message', message: 'x'.repeat(30) }));
  assert.throws(() => encodeBleCommand(id, 1, { kind: 'message', message: '🙂'.repeat(8) }));
  assert.throws(() => encodeBleCommand(id, 0, { kind: 'message', message: 'x' }));
});
test('sensor acknowledgements authenticate values and reject forgery, stale sequences and wrong message checksums', () => {
  const raw = Buffer.alloc(24); raw[0] = 0xd4;
  Buffer.from(id, 'hex').copy(raw, 1); raw.writeUIntBE(101, 7, 6); raw[13] = 5;
  raw.writeUInt16BE(messageChecksum(Buffer.from('hello')), 14);
  const ack = decodeBleAcknowledgment(sign(raw));
  const command = { kind: 'message', sequence: 101, message: 'hello' };
  assert.equal(acknowledgmentMatches(command, ack), true);
  assert.equal(acknowledgmentMatches({ ...command, message: 'world' }, ack), false);
  assert.equal(acknowledgmentMatches({ ...command, sequence: 102 }, ack), false);
  raw[16] ^= 1; assert.throws(() => decodeBleAcknowledgment(raw.toString('base64')));
  raw[0] = 0xc2; raw.writeUIntBE(5, 13, 3);
  const interval = decodeBleAcknowledgment(sign(raw));
  assert.equal(acknowledgmentMatches({ kind: 'interval', sequence: 101, interval_seconds: 5 }, interval), true);
  raw[0] = 0xc4; raw.writeUIntBE(43200, 13, 3);
  const sleepAck = decodeBleAcknowledgment(sign(raw));
  assert.equal(sleepAck.kind, 'sleep');
  assert.equal(acknowledgmentMatches({ kind: 'sleep', sequence: 101, interval_seconds: 43200 }, sleepAck), true);
  assert.equal(acknowledgmentMatches({ kind: 'interval', sequence: 101, interval_seconds: 43200 }, sleepAck), false);
  assert.equal(messageChecksum(Buffer.from('123456789')), 0x29b1);
});
