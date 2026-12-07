'use strict';

/**
 * Encoder/decoder for Chromecast's "CastMessage" envelope.
 *
 * Chromecasts speak protobuf (Google's compact binary format). Instead of
 * pulling in a big protobuf library, we hand-write the one message we need.
 * The schema (from Chromium's cast_channel.proto) is:
 *
 *   message CastMessage {
 *     required ProtocolVersion protocol_version = 1;  // enum, always 0
 *     required string source_id      = 2;             // who is sending
 *     required string destination_id = 3;             // who it's for
 *     required string namespace      = 4;             // which "channel"
 *     required PayloadType payload_type = 5;          // 0 = text, 1 = binary
 *     optional string payload_utf8   = 6;             // JSON goes here
 *     optional bytes  payload_binary = 7;
 *   }
 *
 * Protobuf basics: each field is written as a "key" (field_number << 3 |
 * wire_type) followed by its value. Wire type 0 = varint (a number), wire
 * type 2 = length-delimited (length, then bytes). Varints store 7 bits per
 * byte; the top bit says "more bytes follow".
 *
 * On the wire, every message is prefixed with its length as a 4-byte
 * big-endian number.
 */

const MAX_MESSAGE = 64 * 1024; // Cast messages are small; refuse anything huge.

function encodeVarint(n) {
  const out = [];
  let v = n >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}

function decodeVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    if (pos >= buf.length) throw new Error('Truncated varint');
    const byte = buf[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift > 35) throw new Error('Varint too long');
  }
  return { value: result, next: pos };
}

function field(num, wireType) {
  return encodeVarint((num << 3) | wireType);
}

function stringField(num, str) {
  const bytes = Buffer.from(str, 'utf8');
  return Buffer.concat([field(num, 2), encodeVarint(bytes.length), bytes]);
}

/** Encode a message (payload is an object -> JSON) including the 4-byte length prefix. */
function encode({ sourceId, destinationId, namespace, payload }) {
  const body = Buffer.concat([
    field(1, 0), encodeVarint(0), // protocol_version = CASTV2_1_0
    stringField(2, sourceId),
    stringField(3, destinationId),
    stringField(4, namespace),
    field(5, 0), encodeVarint(0), // payload_type = STRING
    stringField(6, JSON.stringify(payload)),
  ]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Decode one message body (without the length prefix). */
function decode(body) {
  const msg = { protocolVersion: 0, sourceId: '', destinationId: '', namespace: '', payloadType: 0, payloadUtf8: '', payloadBinary: null };
  let pos = 0;
  while (pos < body.length) {
    const key = decodeVarint(body, pos);
    pos = key.next;
    const num = key.value >>> 3;
    const wire = key.value & 7;
    if (wire === 0) {
      const v = decodeVarint(body, pos);
      pos = v.next;
      if (num === 1) msg.protocolVersion = v.value;
      else if (num === 5) msg.payloadType = v.value;
    } else if (wire === 2) {
      const len = decodeVarint(body, pos);
      pos = len.next;
      if (pos + len.value > body.length) throw new Error('Truncated field');
      const bytes = body.subarray(pos, pos + len.value);
      pos += len.value;
      if (num === 2) msg.sourceId = bytes.toString('utf8');
      else if (num === 3) msg.destinationId = bytes.toString('utf8');
      else if (num === 4) msg.namespace = bytes.toString('utf8');
      else if (num === 6) msg.payloadUtf8 = bytes.toString('utf8');
      else if (num === 7) msg.payloadBinary = Buffer.from(bytes);
    } else {
      throw new Error(`Unsupported wire type ${wire}`);
    }
  }
  return msg;
}

/**
 * Turns a TCP/TLS byte stream into whole messages. Data arrives in random
 * chunks, so we buffer until we have a full length-prefixed message.
 */
class MessageReader {
  constructor(onMessage) {
    this.onMessage = onMessage;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32BE(0);
      if (len > MAX_MESSAGE) throw new Error(`Cast message too large (${len} bytes)`);
      if (this.buffer.length < 4 + len) break;
      const body = this.buffer.subarray(4, 4 + len);
      this.buffer = this.buffer.subarray(4 + len);
      this.onMessage(decode(body));
    }
  }
}

module.exports = { encode, decode, MessageReader, encodeVarint, decodeVarint, MAX_MESSAGE };
