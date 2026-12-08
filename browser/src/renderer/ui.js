'use strict';

/**
 * Toolbar UI. Talks to the main process only through window.harbor
 * (see src/preload/ui-preload.js).
 *
 * Security habit used everywhere below: text from websites or devices
 * (page titles, URLs, TV names) is inserted with textContent, never
 * innerHTML, so a page titled "<img onerror=...>" can't run code here.
 */

const $ = (sel) => document.querySelector(sel);
const PANEL_WIDTH = 340;
const PANEL_TITLES = { shield: 'Ad & tracker blocker', vpn: 'VPN', cast: 'Cast to TV' };

let state = null;
let openPanel = null;
let lastUrl = '';
const castUi = { media: [], blobOnly: 0, mediaIndex: -1, deviceId: null, scanned: false, busy: false };

/** Tiny DOM helper: h('div', { class: 'x' }, 'text', childNode) */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c != null) el.append(c);
  return el;
}

function svg(paths) {
  const ns = 'http://www.w3.org/2000/svg';
  const el = document.createElementNS(ns, 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    el.append(p);
  }
  return el;
}

const ICON = {
  close: ['M18 6 6 18M6 6l12 12'],
  audio: ['M11 5 6 9H2v6h4l5 4V5z', 'M15.5 8.5a5 5 0 0 1 0 7'],
  tv: ['M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z', 'M8 21h8'],
  cast: ['M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6', 'M2 12a8 8 0 0 1 8 8M2 16a4 4 0 0 1 4 4'],
  film: ['M4 4h16v16H4z', 'M8 4v16M16 4v16M4 9h4M4 15h4M16 9h4M16 15h4'],
  music: ['M9 18V5l12-2v13', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'],
};

function showMessage(el, text) {
  el.textContent = text || '';
  el.hidden = !text;
}

function errText(err) {
  // Electron prefixes IPC errors with "Error invoking remote method '...': Error: "
  return String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

/* ------------------------------- tabs ------------------------------- */

function renderTabs() {
  const box = $('#tabs');
  box.replaceChildren(
    ...state.tabs.map((t) => {
      let icon;
      if (t.loading) icon = h('span', { class: 'spinner' });
      else if (t.favicon) {
        icon = h('img', { class: 'fav', src: t.favicon, alt: '' });
        icon.addEventListener('error', () => icon.replaceWith(h('span', { class: 'fav blank' })));
      } else icon = h('span', { class: 'fav blank' });

      const close = h('span', { class: 'close', role: 'button', title: 'Close tab', 'aria-label': 'Close tab' }, svg(ICON.close));
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        harbor.closeTab(t.id);
      });
      const tab = h(
        'button',
        { class: `tab${t.active ? ' active' : ''}`, role: 'tab', 'aria-selected': String(t.active), title: t.title },
        icon,
        h('span', { class: 'title' }, t.title),
        t.audible ? h('span', { class: 'audio', title: 'Playing audio' }, svg(ICON.audio)) : null,
        close,
      );
      tab.addEventListener('click', () => harbor.activateTab(t.id));
      tab.addEventListener('auxclick', (e) => {
        if (e.button === 1) harbor.closeTab(t.id); // middle-click closes
      });
      return tab;
    }),
  );
}

function renderToolbar() {
  const t = state.tabs.find((x) => x.active);
  $('#back').disabled = !t || !t.canGoBack;
  $('#forward').disabled = !t || !t.canGoForward;
  $('#reload').classList.toggle('loading', Boolean(t && t.loading));
  $('#reload').title = t && t.loading ? 'Stop' : 'Reload (Ctrl+R)';

  const url = t ? t.url : '';
  const input = $('#address');
  if (document.activeElement !== input || url !== lastUrl) {
    if (document.activeElement !== input) input.value = url === 'about:blank' ? '' : url;
  }
  lastUrl = url;

  const site = $('#site-state');
  site.className = url.startsWith('https://') ? 'secure' : url.startsWith('http://') ? 'insecure' : 'none';
  site.title = url.startsWith('https://') ? 'Secure connection (HTTPS)' : url.startsWith('http://') ? 'Not secure: this page is not encrypted' : '';

  const a = state.adblock;
  const shield = $('#btn-shield');
  shield.classList.toggle('on', a.enabled && !a.siteAllowed);
  $('#shield-count').textContent = a.enabled && a.blockedOnPage > 0 ? (a.blockedOnPage > 99 ? '99+' : String(a.blockedOnPage)) : '';

  const vpnBtn = $('#btn-vpn');
  vpnBtn.classList.toggle('on', state.vpn.enabled);
  vpnBtn.title = state.vpn.enabled ? `VPN on: ${state.vpn.host}` : 'VPN off';

  $('#btn-cast').classList.toggle('casting', Boolean(state.cast.session));
  document.title = t ? `${t.title} – Harbor` : 'Harbor';
}

/* ------------------------------ panels ------------------------------ */

function setPanel(name) {
  openPanel = openPanel === name ? null : name;
  const panel = $('#panel');
  panel.hidden = !openPanel;
  panel.dataset.open = openPanel || '';
  $('#panel-title').textContent = openPanel ? PANEL_TITLES[openPanel] : '';
  for (const btn of document.querySelectorAll('.tool')) btn.classList.toggle('open', btn.dataset.panel === openPanel);
  harbor.setPanelWidth(openPanel ? PANEL_WIDTH : 0);
  if (openPanel === 'vpn') fillVpnForm();
  if (openPanel === 'cast') openCast();
  renderPanels();
}

function renderPanels() {
  if (!state) return;
  renderShield();
  renderVpn();
  renderCast();
}

function renderShield() {
  const a = state.adblock;
  $('#sh-page').textContent = a.enabled && !a.siteAllowed ? String(a.blockedOnPage) : '0';
  $('#sh-site').textContent = a.site || 'this page';
  $('#sh-enabled').checked = a.enabled;
  $('#sh-site-on').checked = a.enabled && !a.siteAllowed;
  $('#sh-site-on').disabled = !a.enabled || !a.site;
  $('#sh-site-hint').textContent = a.siteAllowed ? `Ads are allowed on ${a.site}` : 'Turn off if the site breaks';
  $('#sh-total').textContent = String(a.totalBlocked);
  $('#sh-lists').textContent = { full: 'EasyList + privacy', fallback: 'Basic (offline)', loading: 'Loading…' }[a.listSource] || a.listSource;
}

function renderVpn() {
  const v = state.vpn;
  $('#vpn-enabled').checked = v.enabled;
  $('#vpn-card').classList.toggle('on', v.enabled);
  $('#vpn-headline').textContent = v.enabled ? 'VPN is on' : 'VPN is off';
  $('#vpn-sub').textContent = v.enabled ? `All traffic goes through ${v.scheme}://${v.host}:${v.port}` : 'Sites can see your real IP address';
  $('#vpn-placeholder').hidden = !v.placeholder;
}

function fillVpnForm() {
  const v = state.vpn;
  const f = $('#vpn-form');
  f.scheme.value = v.scheme;
  f.host.value = v.host;
  f.port.value = v.port;
  f.username.value = v.username;
  f.password.value = '';
  f.password.placeholder = v.hasPassword ? '•••••• saved (clear Username to delete)' : '';
  f.bypass.value = v.bypass;
  showMessage($('#vpn-saved'), '');
}

/* ------------------------------- cast ------------------------------- */

async function openCast() {
  await refreshMedia();
  if (!castUi.scanned) scanDevices();
}

async function refreshMedia() {
  try {
    const { media, blobOnly } = await harbor.cast.findMedia();
    const prev = castUi.media[castUi.mediaIndex];
    castUi.media = media;
    castUi.blobOnly = blobOnly;
    const keep = prev ? media.findIndex((m) => m.url === prev.url) : -1;
    castUi.mediaIndex = keep >= 0 ? keep : media.length ? 0 : -1;
  } catch (err) {
    showMessage($('#cast-error'), errText(err));
  }
  renderCast();
}

async function scanDevices() {
  castUi.scanned = true;
  showMessage($('#cast-error'), '');
  try {
    const status = await harbor.cast.scan();
    if (!status.devices.some((d) => d.id === castUi.deviceId)) castUi.deviceId = status.devices[0] ? status.devices[0].id : null;
  } catch (err) {
    showMessage($('#cast-error'), errText(err));
  }
  renderCast();
}

function fmtTime(s) {
  if (!s) return '';
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function renderCast() {
  const c = state.cast;

  // Now casting
  $('#cast-now').hidden = !c.session;
  if (c.session) {
    $('#cast-now-device').textContent = c.session.deviceName;
    $('#cast-now-title').textContent = c.session.title || 'Video';
    const label = { PLAYING: 'Playing', PAUSED: 'Paused', BUFFERING: 'Buffering…', LOADING: 'Starting…', FINISHED: 'Finished', IDLE: 'Idle' };
    $('#cast-now-state').textContent = label[c.session.state] || c.session.state;
    $('#cast-toggle').textContent = c.session.state === 'PAUSED' ? 'Play' : 'Pause';
  }

  // Media list
  const mediaBox = $('#cast-media');
  if (castUi.media.length === 0) {
    mediaBox.replaceChildren(
      h('div', { class: 'empty' }, castUi.blobOnly
        ? "This site's player is locked to the browser (a “blob:” stream), so it can't be sent to a TV. Try the site's own TV app."
        : 'No video found yet. Press play on the video, wait a few seconds, then press Refresh.'),
    );
  } else {
    mediaBox.replaceChildren(
      ...castUi.media.map((m, i) => {
        let file = m.url;
        try {
          file = decodeURIComponent(new URL(m.url).pathname.split('/').pop() || m.url);
        } catch {
          /* keep raw */
        }
        // fromNetwork: not a <video> on the page but a file the page downloaded
        // (often the playlist behind a "blob:" player). Say so, so it's clear why
        // an entry shows up that you can't see on the page.
        const details = [file, fmtTime(m.time) && `from ${fmtTime(m.time)}`, m.fromNetwork && 'found in page traffic'];
        const btn = h(
          'button',
          { class: `option${i === castUi.mediaIndex ? ' selected' : ''}`, title: m.url },
          svg(m.tag === 'audio' ? ICON.music : ICON.film),
          h('span', {}, h('b', {}, m.title || file), h('small', {}, details.filter(Boolean).join(' · '))),
        );
        btn.addEventListener('click', () => {
          castUi.mediaIndex = i;
          renderCast();
        });
        return btn;
      }),
    );
  }

  // Devices
  const devBox = $('#cast-devices');
  $('#cast-scan').disabled = c.scanning;
  $('#cast-scan').textContent = c.scanning ? 'Searching…' : 'Search again';
  if (c.scanning && c.devices.length === 0) {
    devBox.replaceChildren(h('div', { class: 'empty' }, h('span', { class: 'spin-inline' }), 'Looking for TVs on your Wi-Fi…'));
  } else if (c.devices.length === 0) {
    devBox.replaceChildren(
      h('div', { class: 'empty' },
        'No TVs found. Check: the TV is on and on the same Wi-Fi (not a guest network); ' +
        'on a Roku, Settings > System > Advanced system settings > Control by mobile apps is Enabled; ' +
        'your VPN allows local network access (or pause it to test); ' +
        'and Harbor is allowed through your firewall on private networks.'),
    );
  } else {
    devBox.replaceChildren(
      ...c.devices.map((d) => {
        const btn = h(
          'button',
          { class: `option${d.id === castUi.deviceId ? ' selected' : ''}` },
          svg(d.type === 'chromecast' ? ICON.cast : ICON.tv),
          h('span', {}, h('b', {}, d.name), h('small', {}, { chromecast: 'Chromecast', roku: 'Roku' }[d.type] || 'Smart TV (DLNA)')),
        );
        btn.addEventListener('click', () => {
          castUi.deviceId = d.id;
          renderCast();
        });
        return btn;
      }),
    );
  }

  $('#cast-vpn-warn').hidden = !state.vpn.enabled;
  const go = $('#cast-go');
  go.disabled = castUi.busy || castUi.mediaIndex < 0 || !castUi.deviceId;
  go.textContent = castUi.busy ? 'Connecting…' : 'Cast';
}

/* ------------------------------ wiring ------------------------------ */

function wire() {
  $('#newtab').addEventListener('click', () => harbor.newTab());
  $('#back').addEventListener('click', () => harbor.back());
  $('#forward').addEventListener('click', () => harbor.forward());
  $('#reload').addEventListener('click', () => ($('#reload').classList.contains('loading') ? harbor.stop() : harbor.reload()));
  $('#tabstrip').addEventListener('dblclick', (e) => {
    if (e.target === $('#tabstrip') || e.target === $('#tabs')) harbor.newTab();
  });

  const input = $('#address');
  $('#address-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    harbor.go(text);
    input.blur();
  });
  input.addEventListener('focus', () => input.select());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      input.value = lastUrl === 'about:blank' ? '' : lastUrl;
      input.blur();
    }
  });

  for (const btn of document.querySelectorAll('.tool')) btn.addEventListener('click', () => setPanel(btn.dataset.panel));
  $('#panel-close').addEventListener('click', () => setPanel(openPanel));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openPanel && document.activeElement !== input) setPanel(openPanel);
  });

  // Ad blocker
  $('#sh-enabled').addEventListener('change', (e) => harbor.adblock.setEnabled(e.target.checked));
  $('#sh-site-on').addEventListener('change', (e) => harbor.adblock.setSiteAllowed(!e.target.checked));

  // VPN
  $('#vpn-enabled').addEventListener('change', async (e) => {
    showMessage($('#vpn-error'), '');
    try {
      await harbor.vpn.setEnabled(e.target.checked);
      showMessage($('#vpn-ip-out'), '');
    } catch (err) {
      e.target.checked = false;
      showMessage($('#vpn-error'), errText(err));
    }
  });
  $('#vpn-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    showMessage($('#vpn-error'), '');
    showMessage($('#vpn-saved'), '');
    const cfg = { scheme: f.scheme.value, host: f.host.value, port: Number(f.port.value), username: f.username.value, bypass: f.bypass.value };
    try {
      const res = await harbor.vpn.save(cfg, f.password.value ? f.password.value : undefined);
      if (!res.ok) return showMessage($('#vpn-error'), res.errors.join(' '));
      const where = { encrypted: ' Password encrypted with your system keychain.', memory: ' No keychain available: the password is kept until you close Harbor.' }[res.passwordStored] || '';
      showMessage($('#vpn-saved'), 'Saved.' + where);
      f.password.value = '';
    } catch (err) {
      showMessage($('#vpn-error'), errText(err));
    }
  });
  $('#vpn-ip').addEventListener('click', async () => {
    const out = $('#vpn-ip-out');
    out.textContent = 'Checking…';
    try {
      out.textContent = `Sites see: ${await harbor.vpn.checkIp()}`;
    } catch (err) {
      out.textContent = state.vpn.enabled ? 'No connection through the VPN' : `Couldn't check (${errText(err)})`;
    }
  });

  // Cast
  $('#cast-scan').addEventListener('click', scanDevices);
  $('#cast-rescan-media').addEventListener('click', refreshMedia);
  $('#cast-go').addEventListener('click', async () => {
    const media = castUi.media[castUi.mediaIndex];
    if (!media || !castUi.deviceId) return;
    castUi.busy = true;
    showMessage($('#cast-error'), '');
    renderCast();
    try {
      await harbor.cast.start(castUi.deviceId, media);
    } catch (err) {
      showMessage($('#cast-error'), errText(err));
    } finally {
      castUi.busy = false;
      renderCast();
    }
  });
  $('#cast-toggle').addEventListener('click', () => {
    const playing = state.cast.session && state.cast.session.state !== 'PAUSED';
    harbor.cast.control(playing ? 'pause' : 'play').catch((err) => showMessage($('#cast-error'), errText(err)));
  });
  $('#cast-stop').addEventListener('click', () => harbor.cast.control('stop').catch((err) => showMessage($('#cast-error'), errText(err))));

  harbor.on('state', (s) => {
    const prevActive = state && state.activeId;
    state = s;
    renderTabs();
    renderToolbar();
    renderPanels();
    if (openPanel === 'cast' && prevActive !== s.activeId) refreshMedia();
  });
  harbor.on('focus-address', () => {
    input.focus();
    input.select();
  });
  harbor.on('fullscreen', (on) => document.body.classList.toggle('fullscreen', on));
}

wire();
harbor.getState().then((s) => {
  state = s;
  renderTabs();
  renderToolbar();
  renderPanels();
});
