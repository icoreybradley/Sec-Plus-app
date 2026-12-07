'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dgram = require('node:dgram');
const { RokuClient, playPath, rokuFormat, deviceName } = require('../src/main/cast/roku');
const { discoverRoku } = require('../src/main/cast/discovery');

test('play request: every value is encoded, so titles cannot inject parameters', () => {
  const path = playPath({ url: 'https://cdn.org/a b.mp4?x=1&y=2', title: 'Cats & Dogs&u=evil', contentType: 'video/mp4' });
  const q = new URLSearchParams(path.split('?')[1]);
  assert.ok(path.startsWith('input/15985?'));
  assert.equal(q.get('t'), 'v');
  assert.equal(q.get('u'), 'https://cdn.org/a b.mp4?x=1&y=2');
  assert.equal(q.get('videoName'), 'Cats & Dogs&u=evil');
  assert.equal(q.getAll('u').length, 1, 'no second u= sneaked in');
  assert.equal(q.get('videoFormat'), 'mp4');
});

test('audio uses the song parameters; non-web links are refused', () => {
  const q = new URLSearchParams(playPath({ url: 'https://x.org/s.mp3', title: 'S', contentType: 'audio/mpeg' }).split('?')[1]);
  assert.equal(q.get('t'), 'a');
  assert.equal(q.get('songFormat'), 'mp3');
  assert.throws(() => playPath({ url: 'file:///etc/passwd', title: 'x' }), /web links/);
});

test('formats and device names', () => {
  assert.equal(rokuFormat('application/x-mpegURL', 'https://x/live.m3u8'), 'hls');
  assert.equal(rokuFormat('application/dash+xml', 'https://x/a.mpd'), 'dash');
  assert.equal(rokuFormat('video/mp4', 'https://x/a.mp4'), 'mp4');
  const xml = '<device-info><model-name>Roku Ultra</model-name><user-device-name>Den &amp; Kitchen</user-device-name></device-info>';
  assert.equal(deviceName(xml), 'Den & Kitchen');
  assert.equal(deviceName('<device-info><model-name>Roku Ultra</model-name></device-info>'), 'Roku Ultra');
  assert.equal(deviceName(''), 'Roku');
});

/** A fake Roku: ECP over HTTP plus an SSDP responder. */
async function startFakeRoku({ refuse = false } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === '/query/device-info') {
      res.end('<device-info><user-device-name>Living Room Roku</user-device-name></device-info>');
      return;
    }
    res.writeHead(refuse ? 403 : 200);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // SSDP: listen for M-SEARCH roku:ecp and answer from the loopback address.
  const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const replier = dgram.createSocket('udp4');
  await new Promise((r) => replier.bind(0, '127.0.0.1', r));
  listener.on('message', (msg, rinfo) => {
    const text = msg.toString();
    if (!/^M-SEARCH/.test(text) || !/ST: roku:ecp/.test(text)) return;
    const answer = `HTTP/1.1 200 OK\r\nST: roku:ecp\r\nLOCATION: http://127.0.0.1:${port}/\r\nUSN: uuid:roku:ecp:FAKE123\r\n\r\n`;
    replier.send(answer, rinfo.port, '127.0.0.1');
  });
  let ssdp = true;
  await new Promise((r) =>
    listener.bind(1900, () => {
      try {
        listener.addMembership('239.255.255.250');
      } catch {
        ssdp = false;
      }
      r();
    }),
  ).catch(() => (ssdp = false));
  const close = () => {
    server.close();
    listener.close();
    replier.close();
  };
  return { calls, base: `http://127.0.0.1:${port}/`, ssdp, close };
}

test('RokuClient sends play, play/pause and home to the right ECP paths', async () => {
  const roku = await startFakeRoku();
  try {
    const client = new RokuClient(roku.base);
    await client.load({ url: 'https://cdn.org/movie.mp4', contentType: 'video/mp4', title: 'Movie' });
    await client.pause();
    await client.stop();
    assert.equal(roku.calls[0].split('?')[0], 'POST /input/15985');
    assert.match(roku.calls[0], /u=https%3A%2F%2Fcdn.org%2Fmovie.mp4/);
    assert.deepEqual(roku.calls.slice(1), ['POST /keypress/Play', 'POST /keypress/Home']);
  } finally {
    roku.close();
  }
});

test('a Roku with "Control by mobile apps" off gives a clear fix', async () => {
  const roku = await startFakeRoku({ refuse: true });
  try {
    await assert.rejects(new RokuClient(roku.base).load({ url: 'https://x.org/a.mp4' }), /Control by mobile apps/);
  } finally {
    roku.close();
  }
});

test('discovery finds the fake Roku and reads its name', async (t) => {
  const roku = await startFakeRoku();
  try {
    if (!roku.ssdp) return t.skip('multicast not available here');
    const found = await discoverRoku(1500, []);
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'Living Room Roku');
    assert.equal(found[0].type, 'roku');
    assert.equal(found[0].baseUrl, roku.base);
  } finally {
    roku.close();
  }
});
