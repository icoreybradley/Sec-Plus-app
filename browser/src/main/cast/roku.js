'use strict';

/**
 * Casting to Roku with Roku's "External Control Protocol" (ECP).
 *
 *   - Discovery: an SSDP search for "roku:ecp" (see discovery.js). Each Roku
 *     answers with LOCATION: http://<its-ip>:8060/
 *   - Name:  GET  /query/device-info  (XML; <user-device-name> etc.)
 *   - Play:  POST /input/15985?t=v&u=<video url>&videoName=..&videoFormat=..
 *            Roku's built-in "Play on Roku" player then downloads the video
 *            itself. It's the same request Home Assistant's Roku library uses.
 *   - Remote buttons: POST /keypress/Play (toggles play/pause), /keypress/Home.
 *
 * Security: ECP is plain HTTP with no password, so anything on your Wi-Fi can
 * control a Roku. Newer Rokus therefore require "Control by mobile apps" to
 * be enabled in Settings. We only talk to LAN addresses that answered our
 * discovery, and never follow redirects.
 */

const { tagText } = require('./dlna');

function rokuFormat(contentType = '', url = '') {
  const u = url.toLowerCase();
  if (/mpegurl/i.test(contentType) || u.includes('.m3u8')) return 'hls';
  if (/dash/i.test(contentType) || u.includes('.mpd')) return 'dash';
  if (u.includes('.mkv')) return 'mkv';
  if (u.includes('.mov')) return 'mov';
  if (u.includes('.m4v')) return 'm4v';
  if (contentType === 'audio/mpeg') return 'mp3';
  if (contentType === 'audio/mp4') return 'm4a';
  if (contentType.startsWith('audio/')) return 'mp3';
  return 'mp4';
}

/** Path + query for the play request. URLSearchParams encodes everything, so
 *  an "&" in a title can't inject extra parameters. */
function playPath({ url, title, contentType = 'video/mp4' }) {
  if (!/^https?:\/\//i.test(url)) throw new Error('Only web links can be cast');
  const audio = contentType.startsWith('audio/');
  const name = String(title || 'Harbor').slice(0, 120) || 'Harbor';
  const params = audio
    ? { t: 'a', u: url, songName: name, songFormat: rokuFormat(contentType, url) }
    : { t: 'v', u: url, videoName: name, videoFormat: rokuFormat(contentType, url) };
  return `input/15985?${new URLSearchParams(params)}`;
}

/** The name you gave the Roku, or the best fallback. */
function deviceName(xml) {
  for (const tag of ['user-device-name', 'friendly-device-name', 'default-device-name', 'model-name']) {
    const v = tagText(String(xml || ''), tag);
    if (v) return v;
  }
  return 'Roku';
}

class RokuClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
  }

  async post(path) {
    const res = await fetch(this.baseUrl + path, {
      method: 'POST',
      body: '',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        'The Roku refused. On the Roku: Settings > System > Advanced system settings > Control by mobile apps > Enabled.',
      );
    }
    if (!res.ok) throw new Error(`The Roku answered with error ${res.status}`);
  }

  load({ url, contentType, title }) {
    return this.post(playPath({ url, contentType, title }));
  }

  // Roku has a single Play/Pause button, so both send it.
  play() {
    return this.post('keypress/Play');
  }

  pause() {
    return this.post('keypress/Play');
  }

  stop() {
    return this.post('keypress/Home');
  }

  close() {}
}

module.exports = { RokuClient, playPath, rokuFormat, deviceName };
