'use strict';

/**
 * MediaSniffer: notices video and audio files a tab downloads, so the Cast
 * panel can offer them even when the page's player hides the real address.
 *
 * Why this is needed: many players never put the video's web address on the
 * <video> element. Their JavaScript downloads an HLS (.m3u8) or DASH (.mpd)
 * "playlist", fetches the pieces itself and hands them to the player through
 * a "blob:" address that only exists inside this browser. Looking at the page
 * (the DOM) finds only that blob:. The playlist, though, is a normal web
 * address a TV can open. Chromium tells us about every response a page gets
 * (webRequest.onResponseStarted), so we watch for responses whose
 * Content-Type, or file extension, says "this is media".
 *
 * Security & privacy:
 *  - Every URL and header here comes from a website, so it is
 *    attacker-controlled. We keep only http(s) addresses, cap their length
 *    and how many we keep, and never log them or write them to disk. They live
 *    in memory only and are dropped when the tab navigates or closes.
 *  - onResponseStarted is a read-only event (it has no callback), so this
 *    module can't block, slow down or change any request. We only read the
 *    status code and one header; we never see response bodies.
 *  - Requests the ad blocker cancels never get a response, so blocked ads
 *    and trackers never show up here.
 *  - Electron allows only ONE listener per webRequest event per session.
 *    adblock.js owns onBeforeRequest and onHeadersReceived, main.js owns
 *    onBeforeSendHeaders; this module owns onResponseStarted.
 */

const MAX_URL_LENGTH = 4096;
const MAX_PER_TAB = 30;
const MAX_TABS = 200; // memory cap even if a tab is never "forgotten"

// HLS playlists go by several names. TVs (Chromecast, Roku) recognise
// application/x-mpegURL, so we report every variant as that.
const HLS_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  // Not official, but some servers send them. Without this they'd be treated
  // as a plain "video/..." file and the TV would get the wrong type.
  'video/mpegurl',
  'video/x-mpegurl',
]);
const DASH_TYPE = 'application/dash+xml';
const HLS_OUT = 'application/x-mpegURL';

// Media types that are only a *piece* of a stream (an HLS .ts segment, a DASH
// fragment, raw AAC audio from an HLS rendition) or subtitles. A TV can't play
// a piece on its own, so listing them would only confuse.
const PIECE_TYPES = new Set(['video/mp2t', 'video/iso.segment', 'audio/aac', 'text/vtt']);
const PIECE_EXTENSIONS = new Set(['ts', 'm4s', 'aac', 'vtt', 'srt']);

// "I don't know what this is" types. Lots of storage services (Amazon S3 in
// particular) send these for every file, so the file extension decides.
const UNKNOWN_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'binary/octet']);

const EXTENSION_TYPES = {
  m3u8: HLS_OUT,
  mpd: DASH_TYPE,
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
};

// Request kinds that are never the video itself (a script or image that
// claims to be "video/mp4" is junk, not something to cast).
const NEVER_MEDIA_RESOURCES = new Set(['stylesheet', 'script', 'image', 'font', 'ping', 'cspReport', 'webSocket']);

// A MIME type is "type/subtype" made of a small set of characters. Anything
// else (spaces, quotes, "<", ...) is a malformed or hostile header.
const MIME_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;

/** "Video/MP4; codecs=avc1" -> "video/mp4". Malformed values count as unknown (''). */
function cleanContentType(value) {
  if (typeof value !== 'string') return '';
  const type = value.split(';')[0].trim().toLowerCase();
  return MIME_SHAPE.test(type) ? type : '';
}

/**
 * Decide whether one response is something a TV could play.
 * Pure function (no Electron), exported for tests.
 *
 * @returns {{ url: string, contentType: string } | null}
 */
function classifyResponse({ url, contentType, resourceType, statusCode } = {}) {
  // Cheap checks first: this runs for every response of every page.
  const status = Number(statusCode);
  // 2xx only. 206 "Partial Content" is how video players download a file in
  // chunks, so it counts. Errors and redirects (3xx) are not media.
  if (!(status >= 200 && status <= 299)) return null;
  if (NEVER_MEDIA_RESOURCES.has(resourceType)) return null;
  if (typeof url !== 'string' || url.length > MAX_URL_LENGTH || !/^https?:\/\//i.test(url)) return null;

  // Parse properly so the extension comes from the path, not from the query
  // string ("/watch?file=x.mp4") or the #fragment. Only http(s) survives:
  // javascript:, data:, blob:, file: etc. are rejected.
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const match = /\.([a-z0-9]{1,5})$/.exec(parsed.pathname.toLowerCase());
  const ext = match ? match[1] : '';
  if (PIECE_EXTENSIONS.has(ext)) return null;
  // Low-Latency HLS players re-ask for the playlist about every second with
  // "_HLS_msn=..&_HLS_part=..[&_HLS_skip=YES]" added (query names starting
  // with _HLS_ are reserved for these "delivery directives"). Each answer is
  // a moment-in-time or partial ("delta") playlist many TVs can't use, and
  // each one is a new address, so they would crowd out the real playlist,
  // which the player loaded first without them.
  if (/[?&]_HLS_/.test(parsed.search)) return null;

  const type = cleanContentType(contentType);
  if (PIECE_TYPES.has(type)) return null;
  if (HLS_TYPES.has(type)) return { url, contentType: HLS_OUT };
  if (type === DASH_TYPE) return { url, contentType: DASH_TYPE };
  if (type.startsWith('video/') || type.startsWith('audio/')) return { url, contentType: type };

  // The server didn't say what it is: trust a media file extension.
  if (UNKNOWN_TYPES.has(type) && Object.hasOwn(EXTENSION_TYPES, ext)) return { url, contentType: EXTENSION_TYPES[ext] };
  return null;
}

/** Header names are case-insensitive ("Content-Type" vs "content-type").
 *  Electron gives each header as an array of values. */
function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== name) continue;
    const value = headers[key];
    if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : '';
    return typeof value === 'string' ? value : '';
  }
  return '';
}

const isPlaylist = (m) => m.contentType === HLS_OUT || m.contentType === DASH_TYPE;

// A plain media file the page's JavaScript fetched itself (XHR or fetch(),
// both reported as 'xhr'), while the tab also has a playlist. Players that
// read a playlist download the stream in pieces this way, and some pieces end
// in ".mp4" (the "init.mp4" start piece, segments named "123.mp4"). Casting
// one plays nothing or a few seconds, so these are hidden. A whole video
// file played by a <video> element is fetched as 'media' and is kept.
const isStreamPiece = (m, tabHasPlaylist) => tabHasPlaylist && m.fromXhr && !isPlaylist(m);

class MediaSniffer {
  /** @param {Electron.Session} session */
  constructor(session) {
    this.byTab = new Map(); // webContentsId -> [{ url, contentType, fromXhr }] in first-seen order
    session.webRequest.onResponseStarted({ urls: ['<all_urls>'] }, (details) => this.record(details));
  }

  record(details) {
    // Requests made by a service worker or by the browser itself belong to no
    // tab (no id, or -1). We only care about what a tab's page loaded.
    // (iframes share their tab's id, so embedded players are covered.)
    const id = details && details.webContentsId;
    if (!Number.isInteger(id) || id < 0) return;

    const found = classifyResponse({
      url: details.url,
      contentType: headerValue(details.responseHeaders, 'content-type'),
      resourceType: details.resourceType,
      statusCode: details.statusCode,
    });
    if (!found) return;
    const entry = { ...found, fromXhr: details.resourceType === 'xhr' };

    let list = this.byTab.get(id);
    if (!list) {
      // Maps remember insertion order, so the first key is the oldest tab.
      if (this.byTab.size >= MAX_TABS) this.byTab.delete(this.byTab.keys().next().value);
      list = [];
      this.byTab.set(id, list);
    }
    if (list.some((m) => m.url === entry.url)) return; // players re-request the same file a lot
    // A stream piece would be hidden anyway (see snapshot); don't let it take a slot.
    if (isStreamPiece(entry, list.some(isPlaylist))) return;
    if (list.length >= MAX_PER_TAB) {
      // Full: make room by dropping the oldest plain file. Playlists are kept:
      // the first one is usually the "master" playlist, the best thing to
      // cast, and a player can fetch dozens of plain-looking chunks after it.
      // If only playlists are left, keep the older ones (the master among
      // them) and skip the new one.
      const oldestFile = list.findIndex((m) => !isPlaylist(m));
      if (oldestFile === -1) return;
      list.splice(oldestFile, 1);
    }
    list.push(entry);
  }

  /** A copy of what this tab's current page has loaded: [{ url, contentType }]. */
  snapshot(webContentsId) {
    const list = this.byTab.get(webContentsId) || [];
    // Checked here too: pieces fetched before the playlist was seen.
    const hasPlaylist = list.some(isPlaylist);
    return list.filter((m) => !isStreamPiece(m, hasPlaylist)).map(({ url, contentType }) => ({ url, contentType }));
  }

  /** The tab committed a new page: forget the old page's media. */
  clear(webContentsId) {
    this.byTab.delete(webContentsId);
  }

  /** The tab was closed. */
  forget(webContentsId) {
    this.byTab.delete(webContentsId);
  }
}

module.exports = { MediaSniffer, classifyResponse, MAX_PER_TAB };
