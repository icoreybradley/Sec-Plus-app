'use strict';

/**
 * Tab manager. Each tab is a WebContentsView: a separate, sandboxed Chromium
 * page layered under the browser's own toolbar.
 *
 * Tab security settings:
 *  - sandbox: the page runs in Chromium's OS-level sandbox.
 *  - contextIsolation + no nodeIntegration: websites can never touch Node.js
 *    or your files, even if they find a bug in a preload script.
 *  - Navigation is limited to http(s); pop-ups open as normal tabs.
 */

const { EventEmitter } = require('node:events');
const { WebContentsView } = require('electron');
const { isNavigableUrl } = require('./url');

const CHROME_HEIGHT = 88; // tab strip (40) + toolbar (48); must match ui.css

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function errorPage(url, description, vpnOn) {
  const hint = vpnOn
    ? 'The VPN is on. If your VPN server is down or the address is wrong, pages will not load. That is the kill switch protecting your real IP. Check the VPN panel.'
    : 'Check your internet connection, or try again.';
  return (
    'data:text/html;charset=utf-8,' +
    encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>Can't reach this page</title>
<style>body{font:15px/1.5 system-ui,sans-serif;background:#0f1115;color:#d7dbe3;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:520px;padding:24px}h1{font-size:22px;color:#fff;margin:0 0 8px}code{background:#1c2029;padding:2px 6px;border-radius:4px;word-break:break-all}
p{color:#a3aab8}</style><main><h1>Can't reach this page</h1><p><code>${escapeHtml(url)}</code></p>
<p>${escapeHtml(description)}</p><p>${escapeHtml(hint)}</p></main>`)
  );
}

class Tabs extends EventEmitter {
  constructor(win, { adblock, vpn, sniffer }) {
    super();
    this.win = win;
    this.adblock = adblock;
    this.vpn = vpn;
    this.sniffer = sniffer; // remembers media each tab downloaded, for casting (optional)
    this.tabs = new Map(); // id -> { view, favicon, errorUrl }
    this.order = [];
    this.activeId = null;
    this.panelWidth = 0;
    this.fullscreen = false;
    win.on('resize', () => this.layout());
    vpn.on('change', () => {
      for (const { view } of this.tabs.values()) view.webContents.setWebRTCIPHandlingPolicy(vpn.webRtcPolicy());
    });
  }

  create(url, { active = true } = {}) {
    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        safeDialogs: true, // lets users stop sites that spam alert() boxes
      },
    });
    view.setBackgroundColor('#ffffff');
    const wc = view.webContents;
    const id = wc.id;
    const tab = { view, favicon: '', errorUrl: '' };
    this.tabs.set(id, tab);
    const index = this.order.indexOf(this.activeId);
    this.order.splice(index === -1 ? this.order.length : index + 1, 0, id);

    wc.setWebRTCIPHandlingPolicy(this.vpn.webRtcPolicy());
    wc.setWindowOpenHandler(({ url: target }) => {
      if (isNavigableUrl(target)) this.create(target);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, target) => {
      if (!isNavigableUrl(target)) e.preventDefault();
    });
    wc.on('will-redirect', (e, target) => {
      if (!isNavigableUrl(target)) e.preventDefault();
    });
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        tab.favicon = '';
        if (!details.url.startsWith('data:')) tab.errorUrl = '';
        this.adblock.resetTab(id);
      }
      this.changed();
    });
    // New page: the old page's videos must not be offered for casting.
    // We forget them when the new page *commits* (did-navigate fires only for
    // a finished main-frame, cross-document navigation), not when it starts:
    //  - Until the commit, the old page is still on screen and still loading
    //    (a live player keeps re-fetching its playlist). Clearing earlier
    //    would file those under the new page.
    //  - Many navigations never commit (a download link, a "204 No Content"
    //    answer). The old page and its video stay, so its list must too.
    // The new page can't request anything before it commits, so none of its
    // media is lost. (If the new page is itself a video file, normalizeMedia
    // finds it from the page address.)
    wc.on('did-navigate', () => this.sniffer?.clear(id));
    wc.on('did-fail-load', (_e, code, description, failedUrl, isMainFrame) => {
      // -3 = aborted (user hit stop / navigated away): not an error.
      if (!isMainFrame || code === -3 || !isNavigableUrl(failedUrl)) return;
      tab.errorUrl = failedUrl;
      wc.loadURL(errorPage(failedUrl, `${description} (${code})`, this.vpn.config.enabled)).catch(() => {});
    });
    wc.on('page-favicon-updated', (_e, favicons) => {
      tab.favicon = favicons.find((f) => /^https?:/.test(f)) || '';
      this.changed();
    });
    for (const ev of ['page-title-updated', 'did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'media-started-playing', 'media-paused', 'audio-state-changed']) {
      wc.on(ev, () => this.changed());
    }
    wc.on('enter-html-full-screen', () => this.setFullscreen(true));
    wc.on('leave-html-full-screen', () => this.setFullscreen(false));

    this.win.contentView.addChildView(view);
    view.setVisible(false);
    if (active) this.activate(id);
    if (isNavigableUrl(url)) wc.loadURL(url).catch(() => {});
    this.changed();
    return id;
  }

  get(id) {
    return this.tabs.get(id);
  }

  get active() {
    return this.tabs.get(this.activeId);
  }

  get activeContents() {
    const t = this.active;
    return t ? t.view.webContents : null;
  }

  activate(id) {
    if (!this.tabs.has(id)) return;
    this.activeId = id;
    for (const [tid, t] of this.tabs) t.view.setVisible(tid === id);
    this.layout();
    this.tabs.get(id).view.webContents.focus();
    this.changed();
  }

  close(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    const idx = this.order.indexOf(id);
    this.order.splice(idx, 1);
    this.tabs.delete(id);
    this.adblock.forgetTab(id);
    this.sniffer?.forget(id);
    this.win.contentView.removeChildView(tab.view);
    tab.view.webContents.close();
    if (this.order.length === 0) {
      this.win.close();
      return;
    }
    if (this.activeId === id) this.activate(this.order[Math.min(idx, this.order.length - 1)]);
    this.changed();
  }

  cycle(step) {
    if (this.order.length < 2) return;
    const i = this.order.indexOf(this.activeId);
    this.activate(this.order[(i + step + this.order.length) % this.order.length]);
  }

  setPanelWidth(width) {
    this.panelWidth = Math.max(0, Math.min(480, Number(width) || 0));
    this.layout();
  }

  setFullscreen(on) {
    this.fullscreen = on;
    this.win.setFullScreen(on);
    this.emit('fullscreen', on);
    this.layout();
  }

  layout() {
    const tab = this.active;
    if (!tab) return;
    const { width, height } = this.win.getContentBounds();
    if (this.fullscreen) {
      tab.view.setBounds({ x: 0, y: 0, width, height });
    } else {
      tab.view.setBounds({ x: 0, y: CHROME_HEIGHT, width: Math.max(0, width - this.panelWidth), height: Math.max(0, height - CHROME_HEIGHT) });
    }
  }

  /** Displayed URL: on our error page, show the address that failed. */
  displayUrl(tab) {
    const url = tab.view.webContents.getURL();
    return url.startsWith('data:') && tab.errorUrl ? tab.errorUrl : url;
  }

  list() {
    return this.order.map((id) => {
      const t = this.tabs.get(id);
      const wc = t.view.webContents;
      return {
        id,
        title: wc.getTitle() || 'New Tab',
        url: this.displayUrl(t),
        favicon: t.favicon,
        loading: wc.isLoading(),
        audible: wc.isCurrentlyAudible(),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
        active: id === this.activeId,
      };
    });
  }

  /** Coalesce many events into one UI update per tick. */
  changed() {
    if (this.pendingChange) return;
    this.pendingChange = setImmediate(() => {
      this.pendingChange = null;
      this.emit('change');
    });
  }
}

module.exports = { Tabs, CHROME_HEIGHT };
