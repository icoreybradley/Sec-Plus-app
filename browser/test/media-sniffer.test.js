'use strict';

/** Tests for finding castable media in a tab's traffic and in all its frames.
 *  No Electron needed: the session and frames are small fakes. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { MediaSniffer, classifyResponse, MAX_PER_TAB } = require('../src/main/cast/media-sniffer');
const { normalizeMedia, CastManager } = require('../src/main/cast/index');

const ok = (url, contentType, extra = {}) => classifyResponse({ url, contentType, resourceType: 'media', statusCode: 200, ...extra });

/** A stand-in for Electron's session: keeps the onResponseStarted listener so
 *  tests can "deliver" responses to it. */
function fakeSession() {
  const ses = {
    listener: null,
    filter: null,
    webRequest: {
      onResponseStarted(filter, listener) {
        ses.filter = filter;
        ses.listener = listener;
      },
    },
  };
  return ses;
}

/** One response as onResponseStarted reports it. 'media' is how a <video>
 *  element fetches; pass { resourceType: 'xhr' } for a player's own fetches. */
function response(webContentsId, url, contentType, extra = {}) {
  return {
    webContentsId,
    url,
    resourceType: 'media',
    statusCode: 200,
    responseHeaders: contentType === undefined ? {} : { 'Content-Type': [contentType] },
    ...extra,
  };
}

/* ----------------------------- classifyResponse ----------------------------- */

test('sniffer: HLS, DASH and MP4 recognised by content type', () => {
  for (const type of ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']) {
    assert.deepEqual(ok('https://cdn.org/live/master', type), { url: 'https://cdn.org/live/master', contentType: 'application/x-mpegURL' }, type);
  }
  assert.deepEqual(ok('https://cdn.org/manifest', 'application/dash+xml'), { url: 'https://cdn.org/manifest', contentType: 'application/dash+xml' });
  assert.deepEqual(ok('https://cdn.org/v/123', 'video/mp4'), { url: 'https://cdn.org/v/123', contentType: 'video/mp4' });
  assert.deepEqual(ok('http://cdn.org/song', 'audio/mpeg'), { url: 'http://cdn.org/song', contentType: 'audio/mpeg' });
  // 206 Partial Content is how players download big files in chunks.
  assert.equal(ok('https://cdn.org/movie.mp4', 'video/mp4', { statusCode: 206 }).contentType, 'video/mp4');
});

test('sniffer: content type parameters and uppercase are cleaned', () => {
  assert.equal(ok('https://cdn.org/a', 'Video/MP4; codecs="avc1.42E01E"').contentType, 'video/mp4');
  assert.equal(ok('https://cdn.org/a', '  APPLICATION/VND.APPLE.MPEGURL ; charset=UTF-8').contentType, 'application/x-mpegURL');
  assert.equal(ok('https://cdn.org/a', 'Application/Dash+XML;profiles=x').contentType, 'application/dash+xml');
});

test('sniffer: unknown content type falls back to the file extension', () => {
  assert.equal(ok('https://s3.aws.com/b/live.m3u8?sig=1', 'application/octet-stream').contentType, 'application/x-mpegURL');
  assert.equal(ok('https://s3.aws.com/b/show.MPD', 'binary/octet-stream').contentType, 'application/dash+xml');
  assert.equal(ok('https://s3.aws.com/b/clip.mp4', '').contentType, 'video/mp4');
  assert.equal(ok('https://s3.aws.com/b/clip.webm', undefined).contentType, 'video/webm');
  assert.equal(ok('https://s3.aws.com/b/clip.mkv', 'binary/octet').contentType, 'video/x-matroska');
  assert.equal(ok('https://s3.aws.com/b/song.mp3', 'application/octet-stream').contentType, 'audio/mpeg');
  assert.equal(ok('https://s3.aws.com/b/song.m4a', 'application/octet-stream').contentType, 'audio/mp4');
  // Extension must be in the path, not in the query string.
  assert.equal(ok('https://s3.aws.com/get?file=clip.mp4', 'application/octet-stream'), null);
  // Known non-media types never fall back to the extension.
  assert.equal(ok('https://evil.org/trick.mp4', 'text/html'), null);
  assert.equal(ok('https://cdn.org/live.m3u8', 'text/plain'), null);
  assert.equal(ok('https://cdn.org/page', 'application/octet-stream'), null);
});

test('sniffer: stream pieces and subtitles are not offered', () => {
  assert.equal(ok('https://cdn.org/seg-001.ts', 'video/mp2t'), null);
  assert.equal(ok('https://cdn.org/seg-001', 'video/MP2T'), null);
  assert.equal(ok('https://cdn.org/seg-001.ts', 'application/octet-stream'), null);
  assert.equal(ok('https://cdn.org/chunk-5.m4s', 'video/mp4'), null);
  assert.equal(ok('https://cdn.org/chunk-5', 'video/iso.segment'), null);
  assert.equal(ok('https://cdn.org/audio-5.aac', 'audio/aac'), null);
  assert.equal(ok('https://cdn.org/audio-5', 'audio/aac'), null);
  assert.equal(ok('https://cdn.org/subs.vtt', 'text/vtt'), null);
  assert.equal(ok('https://cdn.org/subs.srt', 'application/octet-stream'), null);
});

test('sniffer: Low-Latency HLS reload addresses are not offered', () => {
  const type = 'application/vnd.apple.mpegurl';
  assert.equal(ok('https://cdn.org/v720.m3u8?_HLS_msn=110&_HLS_part=0', type), null);
  assert.equal(ok('https://cdn.org/v720.m3u8?token=abc&_HLS_msn=110&_HLS_skip=YES', type), null);
  assert.equal(ok('https://cdn.org/v720.m3u8?_HLS_skip=v2', 'application/octet-stream'), null);
  // The plain playlist (what the player loads first) is still offered.
  assert.equal(ok('https://cdn.org/v720.m3u8?token=abc', type).contentType, 'application/x-mpegURL');
  // Only the query counts: "_HLS_" in the path or #fragment is just a name.
  assert.equal(ok('https://cdn.org/_HLS_/v.m3u8#_HLS_msn=1', type).contentType, 'application/x-mpegURL');
});

test('sniffer: failed responses and non-media requests are ignored', () => {
  for (const statusCode of [0, 199, 301, 304, 403, 404, 500, undefined, 'x']) {
    assert.equal(ok('https://cdn.org/movie.mp4', 'video/mp4', { statusCode }), null, String(statusCode));
  }
  assert.equal(ok('https://cdn.org/movie.mp4', 'video/mp4', { statusCode: 299 }).url, 'https://cdn.org/movie.mp4');
  for (const resourceType of ['script', 'stylesheet', 'image', 'font']) {
    assert.equal(ok('https://cdn.org/movie.mp4', 'video/mp4', { resourceType }), null, resourceType);
  }
});

test('sniffer: only http(s), length-capped URLs are kept', () => {
  for (const url of ['javascript:alert(1)//.mp4', 'blob:https://site.org/1234', 'data:video/mp4;base64,AAAA', 'file:///home/me/v.mp4', 'ftp://x.org/v.mp4', '', null, 42]) {
    assert.equal(ok(url, 'video/mp4'), null, String(url));
  }
  const long = 'https://cdn.org/' + 'a'.repeat(4096) + '.mp4';
  assert.equal(ok(long, 'video/mp4'), null);
  const justFits = 'https://cdn.org/' + 'a'.repeat(4096 - 'https://cdn.org/'.length - 4) + '.mp4';
  assert.equal(justFits.length, 4096);
  assert.equal(ok(justFits, 'video/mp4').url, justFits);
  // Malformed / hostile content types are treated as "unknown".
  assert.equal(ok('https://cdn.org/x', 'video/mp4<script>'), null);
  assert.equal(ok('https://cdn.org/x.mp4', 'video/mp4<script>').contentType, 'video/mp4');
  assert.equal(classifyResponse(), null);
});

/* ------------------------------ MediaSniffer ------------------------------ */

test('sniffer: listens on onResponseStarted for every URL', () => {
  const ses = fakeSession();
  new MediaSniffer(ses);
  assert.deepEqual(ses.filter, { urls: ['<all_urls>'] });
  assert.equal(typeof ses.listener, 'function');
});

test('sniffer: records per tab, de-duplicated, in first-seen order', () => {
  const ses = fakeSession();
  const sniffer = new MediaSniffer(ses);
  ses.listener(response(7, 'https://cdn.org/a.mp4', 'video/mp4'));
  ses.listener(response(7, 'https://cdn.org/live.m3u8', 'application/vnd.apple.mpegurl'));
  ses.listener(response(7, 'https://cdn.org/a.mp4', 'video/mp4', { statusCode: 206 })); // repeat
  ses.listener(response(7, 'https://cdn.org/app.js', 'text/javascript')); // not media
  ses.listener(response(8, 'https://other.org/b.webm', 'video/webm'));
  assert.deepEqual(sniffer.snapshot(7), [
    { url: 'https://cdn.org/a.mp4', contentType: 'video/mp4' },
    { url: 'https://cdn.org/live.m3u8', contentType: 'application/x-mpegURL' },
  ]);
  assert.deepEqual(sniffer.snapshot(8), [{ url: 'https://other.org/b.webm', contentType: 'video/webm' }]);
  assert.deepEqual(sniffer.snapshot(99), []);

  // snapshot is a copy: changing it doesn't change what the sniffer holds.
  const snap = sniffer.snapshot(7);
  snap[0].url = 'https://evil.org/';
  snap.push({ url: 'x' });
  assert.equal(sniffer.snapshot(7).length, 2);
  assert.equal(sniffer.snapshot(7)[0].url, 'https://cdn.org/a.mp4');
});

test('sniffer: header lookup is case-insensitive, requests without a tab are skipped', () => {
  const ses = fakeSession();
  const sniffer = new MediaSniffer(ses);
  ses.listener({ ...response(3, 'https://cdn.org/1', undefined), responseHeaders: { 'content-type': ['video/mp4'] } });
  ses.listener({ ...response(3, 'https://cdn.org/2', undefined), responseHeaders: { 'CONTENT-TYPE': ['application/dash+xml'] } });
  ses.listener({ ...response(3, 'https://cdn.org/3', undefined), responseHeaders: { 'Content-Type': 'audio/ogg' } });
  ses.listener({ ...response(3, 'https://cdn.org/4', undefined), responseHeaders: { 'X-Content-Type': ['video/mp4'] } });
  ses.listener({ ...response(3, 'https://cdn.org/5', undefined), responseHeaders: undefined });
  assert.deepEqual(
    sniffer.snapshot(3).map((m) => m.contentType),
    ['video/mp4', 'application/dash+xml', 'audio/ogg'],
  );

  // Service workers / the browser itself: no tab id, or -1.
  for (const id of [undefined, -1, null, 'abc', 1.5]) ses.listener(response(id, 'https://cdn.org/sw.mp4', 'video/mp4'));
  ses.listener(null);
  ses.listener(undefined);
  assert.equal(sniffer.snapshot(-1).length, 0);
  assert.equal(sniffer.byTab.size, 1);
});

test('sniffer: keeps at most 30 per tab, playlists survive the longest', () => {
  const ses = fakeSession();
  const sniffer = new MediaSniffer(ses);
  assert.equal(MAX_PER_TAB, 30);
  ses.listener(response(1, 'https://cdn.org/master.m3u8', 'application/x-mpegurl'));
  for (let i = 0; i < 50; i++) ses.listener(response(1, `https://cdn.org/part${i}.mp4`, 'video/mp4'));
  const list = sniffer.snapshot(1);
  assert.equal(list.length, 30);
  assert.equal(list[0].url, 'https://cdn.org/master.m3u8'); // still here
  assert.equal(list[1].url, 'https://cdn.org/part21.mp4'); // oldest files made room
  assert.equal(list[29].url, 'https://cdn.org/part49.mp4'); // newest kept, insertion order
});

test('sniffer: a list full of playlists keeps the master, skips new ones', () => {
  const ses = fakeSession();
  const sniffer = new MediaSniffer(ses);
  const hls = 'application/vnd.apple.mpegurl';
  ses.listener(response(1, 'https://cdn.org/master.m3u8', hls, { resourceType: 'xhr' }));
  // A player that adds a cache-busting number every time it reloads.
  for (let i = 0; i < 40; i++) ses.listener(response(1, `https://cdn.org/v720.m3u8?t=${i}`, hls, { resourceType: 'xhr' }));
  ses.listener(response(1, 'https://cdn.org/late.mp4', 'video/mp4')); // no room, and no file to drop
  const list = sniffer.snapshot(1);
  assert.equal(list.length, 30);
  assert.equal(list[0].url, 'https://cdn.org/master.m3u8');
  assert.equal(list[29].url, 'https://cdn.org/v720.m3u8?t=28');

  // Low-Latency HLS reloads (new address each time) never take a slot.
  const ll = new MediaSniffer(ses);
  ses.listener(response(2, 'https://cdn.org/master.m3u8', hls, { resourceType: 'xhr' }));
  ses.listener(response(2, 'https://cdn.org/v720.m3u8', hls, { resourceType: 'xhr' }));
  for (let n = 0; n < 40; n++) {
    ses.listener(response(2, `https://cdn.org/v720.m3u8?_HLS_msn=${n}&_HLS_part=0&_HLS_skip=YES`, hls, { resourceType: 'xhr' }));
  }
  assert.deepEqual(
    ll.snapshot(2).map((m) => m.url),
    ['https://cdn.org/master.m3u8', 'https://cdn.org/v720.m3u8'],
  );
});

test('sniffer: pieces a playlist player fetched itself are hidden', () => {
  const ses = fakeSession();
  const sniffer = new MediaSniffer(ses);
  const xhr = { resourceType: 'xhr' };
  // Fetched by the page's own script before any playlist: could be a whole
  // clip the player turned into a blob:, so it is offered for now.
  ses.listener(response(1, 'https://cdn.org/clip.mp4', 'video/mp4', xhr));
  assert.deepEqual(sniffer.snapshot(1).map((m) => m.url), ['https://cdn.org/clip.mp4']);

  ses.listener(response(1, 'https://cdn.org/hls/master.m3u8', 'application/vnd.apple.mpegurl', xhr));
  ses.listener(response(1, 'https://cdn.org/hls/init.mp4', 'video/mp4', xhr)); // #EXT-X-MAP start piece
  for (let i = 0; i < 40; i++) ses.listener(response(1, `https://cdn.org/hls/${i}.mp4`, 'video/mp4', xhr));
  ses.listener(response(1, 'https://ads.org/promo.mp4', 'video/mp4')); // a real <video> on the page
  assert.deepEqual(
    sniffer.snapshot(1),
    [
      { url: 'https://cdn.org/hls/master.m3u8', contentType: 'application/x-mpegURL' },
      { url: 'https://ads.org/promo.mp4', contentType: 'video/mp4' },
    ],
  );
  // The pieces didn't take slots either (only clip.mp4 from before the playlist is stored).
  assert.equal(sniffer.byTab.get(1).length, 3);
});

test('sniffer: clear (new page) and forget (tab closed)', () => {
  const ses = fakeSession();
  const sniffer = new MediaSniffer(ses);
  ses.listener(response(1, 'https://cdn.org/a.mp4', 'video/mp4'));
  ses.listener(response(2, 'https://cdn.org/b.mp4', 'video/mp4'));
  sniffer.clear(1);
  assert.deepEqual(sniffer.snapshot(1), []);
  assert.equal(sniffer.snapshot(2).length, 1); // other tabs untouched
  ses.listener(response(1, 'https://cdn.org/a.mp4', 'video/mp4')); // seen again on the new page
  assert.equal(sniffer.snapshot(1).length, 1);
  sniffer.forget(2);
  assert.deepEqual(sniffer.snapshot(2), []);
  assert.equal(sniffer.byTab.has(2), false);
  sniffer.forget(12345); // unknown id: no error
});

/* ------------------------ normalizeMedia + network ------------------------ */

test('cast: network media is appended after page media, de-duplicated', () => {
  const { media, blobOnly } = normalizeMedia(
    [{ tag: 'video', urls: ['https://cdn.org/movie.mp4'], time: 5 }],
    'https://site.org/watch',
    'My Show',
    [
      { url: 'https://cdn.org/movie.mp4', contentType: 'video/mp4' }, // same as the <video>
      { url: 'https://cdn.org/podcast.mp3', contentType: 'audio/mpeg' },
      { url: 'https://cdn.org/podcast.mp3', contentType: 'audio/mpeg' }, // repeat
    ],
  );
  assert.equal(blobOnly, 0);
  assert.equal(media.length, 2);
  assert.equal(media[0].url, 'https://cdn.org/movie.mp4');
  assert.equal(media[0].fromNetwork, undefined);
  assert.equal(media[0].time, 5);
  assert.deepEqual(media[1], {
    url: 'https://cdn.org/podcast.mp3',
    contentType: 'audio/mpeg',
    tag: 'audio',
    time: 0,
    duration: 0,
    title: 'My Show',
    fromNetwork: true,
  });
});

test('cast: playlists from traffic come before plain files', () => {
  const { media } = normalizeMedia([], 'https://site.org/', 'T', [
    { url: 'https://cdn.org/preview.mp4', contentType: 'video/mp4' },
    { url: 'https://cdn.org/show.mpd', contentType: 'application/dash+xml' },
    { url: 'https://cdn.org/clip.webm', contentType: 'video/webm' },
    { url: 'https://cdn.org/master.m3u8', contentType: 'application/x-mpegURL' },
  ]);
  assert.deepEqual(
    media.map((m) => m.url),
    ['https://cdn.org/show.mpd', 'https://cdn.org/master.m3u8', 'https://cdn.org/preview.mp4', 'https://cdn.org/clip.webm'],
  );
  assert.ok(media.every((m) => m.fromNetwork && m.tag === 'video'));
});

test('cast: a blob-only player plus an .m3u8 in traffic is castable', () => {
  const { media, blobOnly } = normalizeMedia([{ tag: 'video', urls: ['blob:https://site.org/abc'] }], 'https://site.org/watch', 'Live', [
    { url: 'https://cdn.org/live/master.m3u8?token=1', contentType: 'application/x-mpegURL' },
  ]);
  assert.equal(blobOnly, 1);
  assert.equal(media.length, 1);
  assert.equal(media[0].contentType, 'application/x-mpegURL');
  assert.equal(media[0].fromNetwork, true);
});

test('cast: network candidates are re-checked and capped at 10', () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ url: `https://cdn.org/v${i}.mp4`, contentType: 'video/mp4' }));
  const { media } = normalizeMedia([], 'https://site.org/', 'T', many);
  assert.equal(media.length, 10);
  assert.equal(media[0].url, 'https://cdn.org/v0.mp4');
  assert.equal(media[9].url, 'https://cdn.org/v9.mp4');

  const hostile = normalizeMedia([], 'https://site.org/', 'T', [
    { url: 'javascript:alert(1)', contentType: 'video/mp4' },
    { url: 'blob:https://site.org/1', contentType: 'video/mp4' },
    { url: 'https://cdn.org/' + 'a'.repeat(5000), contentType: 'video/mp4' },
    { url: 'https://cdn.org/odd.webm', contentType: 'video/webm"><x' }, // re-guessed from the URL
    null,
    'garbage',
  ]);
  assert.deepEqual(hostile.media.map((m) => [m.url, m.contentType]), [['https://cdn.org/odd.webm', 'video/webm']]);
  // Old callers (no network argument) keep working.
  assert.deepEqual(normalizeMedia([], 'https://site.org/', 'T'), { media: [], blobOnly: 0 });
  assert.deepEqual(normalizeMedia([], 'https://site.org/', 'T', 'nope'), { media: [], blobOnly: 0 });
});

/* --------------------------- findMedia: all frames --------------------------- */

function fakeFrame(result) {
  return { executeJavaScript: () => result };
}

test('cast: findMedia asks every frame, survives broken ones, adds traffic', async () => {
  const mainFrame = fakeFrame(Promise.resolve([{ tag: 'video', urls: ['blob:https://site.org/1'] }]));
  const playerIframe = fakeFrame(Promise.resolve([{ tag: 'video', urls: ['https://player.org/embed.mp4'], time: 3 }]));
  const goneFrame = {
    executeJavaScript() {
      throw new Error('Render frame was disposed');
    },
  };
  const rejectingFrame = fakeFrame(Promise.reject(new Error('navigating')));
  const weirdFrame = fakeFrame(Promise.resolve('not an array'));
  mainFrame.framesInSubtree = [mainFrame, playerIframe, goneFrame, rejectingFrame, weirdFrame];
  const wc = {
    mainFrame,
    getURL: () => 'https://site.org/article',
    getTitle: () => 'Article',
    executeJavaScript: () => assert.fail('should use frames, not the top page only'),
  };
  const { media, blobOnly } = await new CastManager().findMedia(wc, [{ url: 'https://cdn.org/hls.m3u8', contentType: 'application/x-mpegURL' }]);
  assert.equal(blobOnly, 1);
  assert.deepEqual(
    media.map((m) => [m.url, Boolean(m.fromNetwork)]),
    [
      ['https://player.org/embed.mp4', false],
      ['https://cdn.org/hls.m3u8', true],
    ],
  );
});

test('cast: findMedia caps page results at 20 and falls back without frames', async () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({ tag: 'video', urls: [`https://cdn.org/f${i}.mp4`] }));
  const a = fakeFrame(Promise.resolve(twelve));
  const b = fakeFrame(Promise.resolve(twelve.map((x, i) => ({ ...x, urls: [`https://cdn.org/g${i}.mp4`] }))));
  a.framesInSubtree = [a, b];
  const capped = await new CastManager().findMedia({ mainFrame: a, getURL: () => 'https://s.org/', getTitle: () => '' });
  assert.equal(capped.media.length, 20);
  assert.equal(capped.media[0].url, 'https://cdn.org/f0.mp4'); // main frame first

  const noFrames = {
    mainFrame: null,
    executeJavaScript: () => Promise.resolve([{ tag: 'audio', urls: ['https://cdn.org/top.mp3'] }]),
    getURL: () => 'https://s.org/',
    getTitle: () => '',
  };
  const fallback = await new CastManager().findMedia(noFrames);
  assert.deepEqual(fallback.media.map((m) => m.url), ['https://cdn.org/top.mp3']);
});

test('cast: a frame that never answers is skipped after 2 seconds', async () => {
  const main = fakeFrame(Promise.resolve([{ tag: 'video', urls: ['https://cdn.org/ok.mp4'] }]));
  const frozen = fakeFrame(new Promise(() => {})); // never settles
  main.framesInSubtree = [main, frozen];
  const started = Date.now();
  const { media } = await new CastManager().findMedia({ mainFrame: main, getURL: () => 'https://s.org/', getTitle: () => '' });
  const took = Date.now() - started;
  assert.deepEqual(media.map((m) => m.url), ['https://cdn.org/ok.mp4']);
  assert.ok(took >= 1900 && took < 4000, `took ${took} ms`);
});
