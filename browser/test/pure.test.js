'use strict';

/** Tests for logic that doesn't need Electron or a network. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeInput, isNavigableUrl, SEARCH_URL } = require('../src/main/url');
const { validateProxy, buildProxyConfig, isPlaceholder, DEFAULT_PROXY } = require('../src/main/proxy-config');
const { isPrivateIp, cleanName } = require('../src/main/cast/discovery');
const { normalizeMedia, guessContentType } = require('../src/main/cast/index');

test('address bar: hosts, URLs and searches', () => {
  assert.equal(normalizeInput('example.com'), 'https://example.com/');
  assert.equal(normalizeInput('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normalizeInput('localhost:3000'), 'http://localhost:3000/');
  assert.equal(normalizeInput('192.168.1.1'), 'http://192.168.1.1/');
  assert.equal(normalizeInput('security plus ports'), SEARCH_URL + 'security%20plus%20ports');
  assert.equal(normalizeInput(''), 'about:blank');
});

test('address bar: dangerous schemes become searches, never navigations', () => {
  for (const evil of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<h1>hi', 'chrome://settings', 'vbscript:x']) {
    assert.ok(normalizeInput(evil).startsWith(SEARCH_URL), evil);
    assert.equal(isNavigableUrl(evil), false, evil);
  }
  assert.equal(isNavigableUrl('https://ok.org'), true);
});

test('proxy: placeholder detection', () => {
  assert.equal(isPlaceholder(DEFAULT_PROXY), true);
  assert.equal(isPlaceholder({ host: 'vpn.myprovider.net' }), false);
});

test('proxy: rules are fail-closed (no DIRECT fallback)', () => {
  const cfg = buildProxyConfig({ enabled: true, scheme: 'socks5', host: '10.8.0.1', port: 1080, bypass: '<local>' });
  assert.deepEqual(cfg, { mode: 'fixed_servers', proxyRules: 'socks5://10.8.0.1:1080', proxyBypassRules: '<local>' });
  assert.ok(!cfg.proxyRules.includes('DIRECT'));
  assert.deepEqual(buildProxyConfig({ enabled: false }), { mode: 'system' });
});

test('proxy: validation rejects bad input and rule injection', () => {
  assert.equal(validateProxy({ scheme: 'socks5', host: 'vpn.net', port: 1080 }).ok, true);
  assert.equal(validateProxy({ scheme: 'ftp', host: 'vpn.net', port: 1080 }).ok, false);
  assert.equal(validateProxy({ scheme: 'http', host: 'vpn.net', port: 70000 }).ok, false);
  assert.equal(validateProxy({ scheme: 'http', host: 'a.net;direct://', port: 80 }).ok, false);
  assert.equal(validateProxy({ scheme: 'http', host: 'a.net', port: 80, bypass: '<local>;evil' }).ok, false);
});

test('cast discovery: only LAN addresses are trusted', () => {
  for (const ip of ['192.168.0.5', '10.1.2.3', '172.20.0.1', '169.254.1.1', 'fe80::1', 'fd12::3']) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2001:4860::8888', 'not-an-ip']) assert.equal(isPrivateIp(ip), false, ip);
  assert.equal(cleanName('Bad\u0000Name\u001b[31m', 'x'), 'BadName[31m');
});

test('cast: media detection keeps http(s), flags blob-only players', () => {
  const { media, blobOnly } = normalizeMedia(
    [
      { tag: 'video', urls: ['https://cdn.org/movie.mp4'], time: 12.5 },
      { tag: 'video', urls: ['blob:https://yt.com/123'] },
      { tag: 'audio', urls: ['https://cdn.org/song.mp3'] },
      { tag: 'video', urls: ['https://cdn.org/movie.mp4'] }, // duplicate
      { tag: 'video', urls: ['javascript:alert(1)'] },
      'garbage',
    ],
    'https://site.org/watch',
    'Title',
  );
  assert.equal(media.length, 2);
  assert.equal(media[0].contentType, 'video/mp4');
  assert.equal(media[0].time, 12.5);
  assert.equal(media[1].contentType, 'audio/mpeg');
  assert.equal(blobOnly, 1);
  assert.equal(guessContentType('https://x.org/live.m3u8?token=1'), 'application/x-mpegURL');
  assert.equal(normalizeMedia(null, 'https://x.org/direct.webm', 't').media[0].contentType, 'video/webm');
});

test('cast discovery: searches every real network adapter, never loopback', () => {
  const { localAddresses } = require('../src/main/cast/discovery');
  const os = require('node:os');
  const addrs = localAddresses();
  const expected = Object.values(os.networkInterfaces()).flat().filter((i) => (i.family === 'IPv4' || i.family === 4) && !i.internal).map((i) => i.address);
  assert.deepEqual(addrs.sort(), [...new Set(expected)].sort());
  assert.ok(!addrs.includes('127.0.0.1'));
});
