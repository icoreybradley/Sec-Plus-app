'use strict';

/**
 * CastManager: discovery + "send this video to that TV" + remote controls.
 *
 * What can be cast: videos with a real web address (MP4, WebM, HLS .m3u8,
 * MP3, ...). The TV fetches that address itself. Big streaming sites
 * (YouTube, Netflix) use "blob:" addresses that only exist inside the
 * browser, so they can't be handed to a TV this way. Their own apps on the
 * TV do that, using private app IDs.
 *
 * Where we look for videos:
 *  1. Every frame of the page, including embedded players in iframes from
 *     other sites (FIND_MEDIA_SCRIPT reads <video>/<audio> elements).
 *  2. What the tab downloaded (media-sniffer.js). This finds the HLS/DASH
 *     playlist behind many "blob:" players, which step 1 can't see.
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

const MAX_URL_LENGTH = 4096;
const MAX_DOM_ITEMS = 20; // <video>/<audio> elements, all frames together
const MAX_NETWORK_ITEMS = 10; // extra candidates from the tab's traffic
const MAX_FRAMES = 50; // ad-heavy pages can have many iframes
const FRAME_TIMEOUT_MS = 2000;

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

/** Resolve to `fallback` if `promise` takes longer than `ms`. A frozen,
 *  busy or half-loaded iframe must not make the Cast panel hang forever. */
function withTimeout(promise, ms, fallback) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Run FIND_MEDIA_SCRIPT in one frame (or a whole WebContents). Never throws:
 *  a frame that is gone, navigating or slow just contributes nothing. */
async function findMediaIn(target) {
  try {
    const result = await withTimeout(target.executeJavaScript(FIND_MEDIA_SCRIPT, false), FRAME_TIMEOUT_MS, []);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

const isPlaylistType = (type) => /mpegurl|dash\+xml/i.test(type);

/**
 * Turn the page's raw (untrusted!) answer into a clean list of castable media.
 * `network` is what media-sniffer.js saw the tab download ({ url, contentType }),
 * also website-controlled, so it is checked again here.
 * Exported for tests.
 */
function normalizeMedia(raw, pageUrl, pageTitle, network = []) {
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

  // Then what the tab downloaded. Playlists (HLS/DASH) go first: a playlist
  // is the whole video, while a plain file seen in traffic is often just a
  // chunk the page's own player fetched, or a short preview clip.
  const candidates = (Array.isArray(network) ? network : [])
    .slice(0, 100)
    .filter((m) => m && typeof m.url === 'string' && m.url.length <= MAX_URL_LENGTH && /^https?:\/\//i.test(m.url))
    .map((m) => ({
      url: m.url,
      // Only a plain "type/subtype" is passed on to the TV; anything odd is re-guessed.
      contentType:
        typeof m.contentType === 'string' && /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(m.contentType) ? m.contentType : guessContentType(m.url),
    }));
  const ordered = [...candidates.filter((m) => isPlaylistType(m.contentType)), ...candidates.filter((m) => !isPlaylistType(m.contentType))];
  let added = 0;
  for (const { url, contentType } of ordered) {
    if (added >= MAX_NETWORK_ITEMS) break;
    if (seen.has(url)) continue; // already found on the page itself
    seen.add(url);
    media.push({
      url,
      contentType,
      tag: contentType.toLowerCase().startsWith('audio/') ? 'audio' : 'video',
      time: 0,
      duration: 0,
      title: String(pageTitle || '').slice(0, 120),
      fromNetwork: true,
    });
    added += 1;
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

  /**
   * List castable media for a tab: <video>/<audio> elements in every frame,
   * plus `networkMedia` (what the tab downloaded, from MediaSniffer.snapshot).
   */
  async findMedia(webContents, networkMedia = []) {
    // Embedded players usually live in an iframe from another site (a video
    // host's player on a news article). webContents.executeJavaScript only
    // reaches the top page, so ask every frame. The main process may do this
    // even for cross-origin frames; the page itself could not.
    let frames = [];
    try {
      const main = webContents.mainFrame;
      if (main) frames = Array.isArray(main.framesInSubtree) && main.framesInSubtree.length ? main.framesInSubtree : [main];
    } catch {
      frames = []; // page being torn down
    }
    const targets = frames.length ? frames.slice(0, MAX_FRAMES) : [webContents];
    const results = await Promise.all(targets.map(findMediaIn));

    // framesInSubtree starts with the main frame, so the top page's videos
    // come first. The cap stops a page with many players (or a hostile one)
    // from flooding the list.
    const raw = [];
    for (const items of results) {
      for (const item of items) {
        if (raw.length >= MAX_DOM_ITEMS) break;
        raw.push(item);
      }
    }
    return normalizeMedia(raw, webContents.getURL(), webContents.getTitle(), networkMedia);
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
