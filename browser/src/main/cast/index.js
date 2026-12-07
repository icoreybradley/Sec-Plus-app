'use strict';

/**
 * CastManager: discovery + "send this video to that TV" + remote controls.
 *
 * What can be cast: videos with a real web address (MP4, WebM, HLS .m3u8,
 * MP3, ...). The TV fetches that address itself. Big streaming sites
 * (YouTube, Netflix) use "blob:" addresses that only exist inside the
 * browser, so they can't be handed to a TV this way. Their own apps on the
 * TV do that, using private app IDs.
 */

const { EventEmitter } = require('node:events');
const { discoverAll } = require('./discovery');
const { ChromecastClient } = require('./chromecast');
const { DlnaClient } = require('./dlna');
const { RokuClient } = require('./roku');

const TYPES = [
  [/\.mp4($|\?)/i, 'video/mp4'],
  [/\.m4v($|\?)/i, 'video/mp4'],
  [/\.webm($|\?)/i, 'video/webm'],
  [/\.m3u8($|\?)/i, 'application/x-mpegURL'],
  [/\.mpd($|\?)/i, 'application/dash+xml'],
  [/\.mp3($|\?)/i, 'audio/mpeg'],
  [/\.m4a($|\?)/i, 'audio/mp4'],
  [/\.(ogg|oga)($|\?)/i, 'audio/ogg'],
  [/\.wav($|\?)/i, 'audio/wav'],
];

function guessContentType(url, tag) {
  for (const [re, type] of TYPES) if (re.test(url)) return type;
  return tag === 'audio' ? 'audio/mpeg' : 'video/mp4';
}

// Runs inside the web page. Must be self-contained (no outside variables).
const FIND_MEDIA_SCRIPT = `(() => {
  const out = [];
  for (const el of document.querySelectorAll('video, audio')) {
    const urls = [el.currentSrc, el.src, ...[...el.querySelectorAll('source')].map(s => s.src)];
    out.push({
      tag: el.tagName.toLowerCase(),
      urls: urls.filter(Boolean).slice(0, 5),
      time: Number.isFinite(el.currentTime) ? el.currentTime : 0,
      duration: Number.isFinite(el.duration) ? el.duration : 0,
      width: el.videoWidth || 0,
    });
    if (out.length >= 20) break;
  }
  return out;
})()`;

const PAUSE_PAGE_MEDIA_SCRIPT = `document.querySelectorAll('video, audio').forEach(el => { try { el.pause(); } catch {} })`;

/**
 * Turn the page's raw (untrusted!) answer into a clean list of castable media.
 * Exported for tests.
 */
function normalizeMedia(raw, pageUrl, pageTitle) {
  const media = [];
  let blobOnly = 0;
  const seen = new Set();

  // The page itself may be a direct video file (e.g. https://site/video.mp4).
  const pageType = TYPES.find(([re]) => re.test(pageUrl || ''));
  if (pageType && /^https?:/i.test(pageUrl)) {
    seen.add(pageUrl);
    media.push({ url: pageUrl, contentType: pageType[1], tag: 'video', time: 0, title: pageTitle });
  }

  for (const item of Array.isArray(raw) ? raw : []) {
    const urls = (Array.isArray(item && item.urls) ? item.urls : []).filter((u) => typeof u === 'string' && u.length < 4096);
    const http = urls.find((u) => /^https?:\/\//i.test(u));
    if (!http) {
      if (urls.some((u) => u.startsWith('blob:'))) blobOnly += 1;
      continue;
    }
    if (seen.has(http)) continue;
    seen.add(http);
    const tag = item.tag === 'audio' ? 'audio' : 'video';
    media.push({
      url: http,
      contentType: guessContentType(http, tag),
      tag,
      time: Math.max(0, Number(item.time) || 0),
      duration: Math.max(0, Number(item.duration) || 0),
      title: String(pageTitle || '').slice(0, 120),
    });
  }
  return { media, blobOnly };
}

class CastManager extends EventEmitter {
  constructor() {
    super();
    this.devices = [];
    this.scanning = false;
    this.session = null; // { device, client, media, state }
  }

  async scan() {
    if (this.scanning) return this.devices;
    this.scanning = true;
    this.emit('change');
    try {
      this.devices = await discoverAll(3500);
    } finally {
      this.scanning = false;
      this.emit('change');
    }
    return this.devices;
  }

  async findMedia(webContents) {
    let raw = [];
    try {
      raw = await webContents.executeJavaScript(FIND_MEDIA_SCRIPT, false);
    } catch {
      /* page not ready / navigation in progress */
    }
    return normalizeMedia(raw, webContents.getURL(), webContents.getTitle());
  }

  async cast(deviceId, media, webContents) {
    const device = this.devices.find((d) => d.id === deviceId);
    if (!device) throw new Error('That TV is no longer available. Search again.');
    if (!/^https?:\/\//i.test(media.url)) throw new Error('This video cannot be cast.');

    await this.stop().catch(() => {});
    let client;
    if (device.type === 'chromecast') {
      client = new ChromecastClient();
      await client.connect(device.host, device.port);
      client.on('status', (s) => this.setState(s.state, s.idleReason));
      client.on('close', () => {
        if (this.session && this.session.client === client) {
          this.session = null;
          this.emit('change');
        }
      });
      client.on('error', () => {});
    } else if (device.type === 'roku') {
      client = new RokuClient(device.baseUrl);
    } else {
      client = new DlnaClient(device.controlUrl);
    }

    this.session = { device, client, media, state: 'LOADING' };
    this.emit('change');
    try {
      await client.load({ url: media.url, contentType: media.contentType, title: media.title, startTime: media.time });
      this.setState('PLAYING');
      // Pause the copy in the browser so it doesn't play twice.
      if (webContents && !webContents.isDestroyed()) webContents.executeJavaScript(PAUSE_PAGE_MEDIA_SCRIPT).catch(() => {});
    } catch (err) {
      client.close();
      this.session = null;
      this.emit('change');
      throw err;
    }
  }

  setState(state, reason) {
    if (!this.session) return;
    this.session.state = state || this.session.state;
    if (state === 'IDLE' && reason === 'FINISHED') this.session.state = 'FINISHED';
    this.emit('change');
  }

  async control(action) {
    if (!this.session) throw new Error('Nothing is casting');
    const { client } = this.session;
    if (action === 'play') {
      await client.play();
      this.setState('PLAYING');
    } else if (action === 'pause') {
      await client.pause();
      this.setState('PAUSED');
    } else if (action === 'stop') {
      await this.stop();
    } else {
      throw new Error('Unknown action');
    }
  }

  async stop() {
    if (!this.session) return;
    const { client } = this.session;
    this.session = null;
    try {
      await client.stop();
    } finally {
      client.close();
      this.emit('change');
    }
  }

  status() {
    return {
      scanning: this.scanning,
      devices: this.devices.map(({ id, type, name }) => ({ id, type, name })),
      session: this.session
        ? {
            deviceName: this.session.device.name,
            deviceType: this.session.device.type,
            title: this.session.media.title,
            state: this.session.state,
          }
        : null,
    };
  }
}

module.exports = { CastManager, normalizeMedia, guessContentType };
