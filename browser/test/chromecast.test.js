'use strict';

/**
 * Talks to a fake Chromecast: a real TLS server speaking the CastV2 protocol,
 * so the full connect -> launch -> load -> pause -> stop flow is exercised.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { encode, MessageReader } = require('../src/main/cast/castmessage');
const { ChromecastClient, NS, DEFAULT_MEDIA_RECEIVER } = require('../src/main/cast/chromecast');

function selfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbor-cast-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=fake-chromecast'], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function startFakeChromecast({ failLoad = false } = {}) {
  const log = [];
  const server = tls.createServer(selfSignedCert(), (socket) => {
    const reply = (msg, payload) =>
      socket.write(encode({ sourceId: msg.destinationId, destinationId: msg.sourceId, namespace: msg.namespace, payload }));
    const reader = new MessageReader((msg) => {
      const data = JSON.parse(msg.payloadUtf8);
      log.push({ ns: msg.namespace, to: msg.destinationId, ...data });
      if (msg.namespace === NS.receiver && data.type === 'LAUNCH') {
        reply(msg, {
          type: 'RECEIVER_STATUS',
          requestId: data.requestId,
          status: { applications: [{ appId: data.appId, sessionId: 'sess-1', transportId: 'web-7' }] },
        });
      } else if (msg.namespace === NS.media && data.type === 'LOAD') {
        if (failLoad) return reply(msg, { type: 'LOAD_FAILED', requestId: data.requestId });
        reply(msg, { type: 'MEDIA_STATUS', requestId: data.requestId, status: [{ mediaSessionId: 42, playerState: 'PLAYING' }] });
      } else if (msg.namespace === NS.media && (data.type === 'PAUSE' || data.type === 'PLAY')) {
        reply(msg, {
          type: 'MEDIA_STATUS',
          requestId: data.requestId,
          status: [{ mediaSessionId: data.mediaSessionId, playerState: data.type === 'PAUSE' ? 'PAUSED' : 'PLAYING' }],
        });
      } else if (msg.namespace === NS.receiver && data.type === 'STOP') {
        reply(msg, { type: 'RECEIVER_STATUS', requestId: data.requestId, status: { applications: [] } });
      }
    });
    socket.on('data', (c) => reader.push(c));
    socket.on('error', () => {});
    // The device pings us; we must answer PONG.
    socket.write(encode({ sourceId: 'receiver-0', destinationId: 'sender-harbor', namespace: NS.heartbeat, payload: { type: 'PING' } }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, log, port: server.address().port })));
}

test('full cast flow against a fake Chromecast', async () => {
  const { server, log, port } = await startFakeChromecast();
  const client = new ChromecastClient();
  const states = [];
  client.on('status', (s) => states.push(s.state));
  try {
    await client.connect('127.0.0.1', port);
    await client.load({ url: 'https://example.org/movie.mp4', contentType: 'video/mp4', title: 'Test' });
    assert.equal(client.transportId, 'web-7');
    assert.equal(client.mediaSessionId, 42);
    await client.pause();
    await client.play();
    await client.stop();

    const types = log.map((m) => `${m.to}:${m.type}`);
    // The heartbeat reply can arrive at any moment, so check it on its own.
    assert.ok(types.includes('receiver-0:PONG'), 'answered the device PING');
    assert.deepEqual(types.filter((t) => !t.endsWith(':PING') && !t.endsWith(':PONG')), [
      'receiver-0:CONNECT',
      'receiver-0:LAUNCH',
      'web-7:CONNECT',
      'web-7:LOAD',
      'web-7:PAUSE',
      'web-7:PLAY',
      'receiver-0:STOP',
    ]);
    const launch = log.find((m) => m.type === 'LAUNCH');
    assert.equal(launch.appId, DEFAULT_MEDIA_RECEIVER);
    const load = log.find((m) => m.type === 'LOAD');
    assert.equal(load.media.contentId, 'https://example.org/movie.mp4');
    assert.deepEqual(states, ['PLAYING', 'PAUSED', 'PLAYING']);
  } finally {
    client.close();
    server.close();
  }
});

test('a LOAD_FAILED reply becomes a readable error', async () => {
  const { server, port } = await startFakeChromecast({ failLoad: true });
  const client = new ChromecastClient();
  try {
    await client.connect('127.0.0.1', port);
    await assert.rejects(client.load({ url: 'https://example.org/x.mp4', contentType: 'video/mp4' }), /LOAD_FAILED/);
  } finally {
    client.close();
    server.close();
  }
});

test('connecting to a closed port fails cleanly', async () => {
  const client = new ChromecastClient();
  await assert.rejects(client.connect('127.0.0.1', 1, { timeoutMs: 2000 }));
});
