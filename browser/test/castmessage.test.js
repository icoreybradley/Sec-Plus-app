'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encode, decode, MessageReader, encodeVarint, decodeVarint, MAX_MESSAGE } = require('../src/main/cast/castmessage');

test('varints round-trip, including multi-byte values', () => {
  for (const n of [0, 1, 127, 128, 300, 16384, 2 ** 31 - 1]) {
    const buf = encodeVarint(n);
    assert.equal(decodeVarint(buf, 0).value, n);
  }
  assert.deepEqual([...encodeVarint(300)], [0xac, 0x02]); // the classic protobuf docs example
});

test('encode -> decode keeps every field', () => {
  const framed = encode({ sourceId: 'sender-0', destinationId: 'receiver-0', namespace: 'urn:x-cast:test', payload: { type: 'PING', emoji: 'é📺' } });
  assert.equal(framed.readUInt32BE(0), framed.length - 4);
  const msg = decode(framed.subarray(4));
  assert.equal(msg.sourceId, 'sender-0');
  assert.equal(msg.destinationId, 'receiver-0');
  assert.equal(msg.namespace, 'urn:x-cast:test');
  assert.deepEqual(JSON.parse(msg.payloadUtf8), { type: 'PING', emoji: 'é📺' });
});

test('reader reassembles messages split across random chunks', () => {
  const a = encode({ sourceId: 's', destinationId: 'd', namespace: 'n', payload: { i: 1 } });
  const b = encode({ sourceId: 's', destinationId: 'd', namespace: 'n', payload: { i: 2, pad: 'x'.repeat(500) } });
  const all = Buffer.concat([a, b]);
  const got = [];
  const reader = new MessageReader((m) => got.push(JSON.parse(m.payloadUtf8).i));
  for (let i = 0; i < all.length; i += 7) reader.push(all.subarray(i, i + 7));
  assert.deepEqual(got, [1, 2]);
});

test('reader refuses oversized messages (memory-exhaustion guard)', () => {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(MAX_MESSAGE + 1);
  const reader = new MessageReader(() => {});
  assert.throws(() => reader.push(header), /too large/);
});

test('decoder rejects truncated input instead of reading past the end', () => {
  const framed = encode({ sourceId: 's', destinationId: 'd', namespace: 'n', payload: {} });
  assert.throws(() => decode(framed.subarray(4, framed.length - 3)), /Truncated/);
});
