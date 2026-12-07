'use strict';

/**
 * Ad & tracker blocking, built on Ghostery's open-source engine (the same
 * filter format as uBlock Origin / EasyList).
 *
 * Two kinds of blocking happen:
 *  1. Network blocking: every request a page makes is checked against the
 *     filter lists *before* it leaves your computer. Ads and trackers are
 *     cancelled, so they never load and never see your IP.
 *  2. Cosmetic blocking: a small script hides the empty boxes ads leave behind.
 *
 * We wire the engine into Electron ourselves (instead of the library's
 * one-line helper) so that we can add a per-site allowlist: "allow ads on
 * this site" for sites that break or that you want to support.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { app, ipcMain, net } = require('electron');
const { ElectronBlocker } = require('@ghostery/adblocker-electron');
const settings = require('./settings');

const PRELOAD_PATH = path.resolve(require.resolve('@ghostery/adblocker-electron-preload'));
const IPC_COSMETIC = '@ghostery/adblocker/inject-cosmetic-filters';
const IPC_MUTATION = '@ghostery/adblocker/is-mutation-observer-enabled';

// Used only when the full lists can't be downloaded and nothing is cached.
const FALLBACK_FILTERS = [
  '||doubleclick.net^',
  '||googlesyndication.com^',
  '||googleadservices.com^',
  '||google-analytics.com^',
  '||googletagmanager.com^',
  '||adservice.google.com^',
  '||adnxs.com^',
  '||criteo.com^',
  '||taboola.com^',
  '||outbrain.com^',
  '||scorecardresearch.com^',
  '||amazon-adsystem.com^',
  '||facebook.net/*/fbevents.js',
  '||hotjar.com^',
  '##.ad-banner',
  '##.adsbygoogle',
].join('\n');

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** "www.news.com" and "m.news.com" both match an allowlist entry "news.com". */
function hostMatches(host, entry) {
  return host === entry || host.endsWith('.' + entry);
}

class AdBlock extends EventEmitter {
  constructor() {
    super();
    this.blocker = null;
    this.session = null;
    this.active = false;
    this.listSource = 'loading'; // 'full' | 'cached' | 'fallback'
    this.blockedByTab = new Map(); // webContentsId -> count for current page
    this.totalBlocked = 0;
  }

  async init(session) {
    this.session = session;
    const cachePath = path.join(app.getPath('userData'), 'adblock-engine.bin');
    try {
      // net.fetch uses Chromium's network stack (and the VPN, if it's on).
      this.blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking((url, init) => net.fetch(url, init), {
        path: cachePath,
        read: fs.readFile,
        write: fs.writeFile,
      });
      this.listSource = 'full';
    } catch (err) {
      console.warn('[adblock] full lists unavailable, using fallback:', err.message);
      this.blocker = ElectronBlocker.parse(FALLBACK_FILTERS, { loadCosmeticFilters: true });
      this.listSource = 'fallback';
    }

    const count = (request) => {
      const id = request.tabId;
      if (typeof id !== 'number' || id < 0) return;
      this.blockedByTab.set(id, (this.blockedByTab.get(id) || 0) + 1);
      this.totalBlocked += 1;
      this.emit('blocked', id);
    };
    this.blocker.on('request-blocked', count);
    this.blocker.on('request-redirected', count); // replaced by a harmless stub = blocked too

    if (settings.get().adblock.enabled) this.enable();
    this.emit('change');
  }

  isAllowlisted(pageUrl) {
    const host = hostOf(pageUrl);
    if (!host) return false;
    return settings.get().adblock.allowlist.some((entry) => hostMatches(host, entry));
  }

  /** Which page is this request for? (The tab's URL, or the URL being opened.) */
  pageUrlFor(details) {
    if (details.resourceType === 'mainFrame') return details.url;
    try {
      return details.webContents ? details.webContents.getURL() : details.referrer || '';
    } catch {
      return '';
    }
  }

  enable() {
    if (this.active || !this.blocker) return;
    const ses = this.session;
    const b = this.blocker;

    this.preloadId = ses.registerPreloadScript({ type: 'frame', filePath: PRELOAD_PATH });
    ipcMain.handle(IPC_COSMETIC, (event, url, msg) => {
      if (this.isAllowlisted(event.sender.getURL())) return undefined;
      return b.onInjectCosmeticFilters(event, url, msg);
    });
    ipcMain.handle(IPC_MUTATION, (event) => b.onIsMutationObserverEnabled(event));

    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      if (this.isAllowlisted(this.pageUrlFor(details))) return callback({});
      return b.onBeforeRequest(details, callback);
    });
    ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, callback) => {
      if (this.isAllowlisted(this.pageUrlFor(details))) return callback({});
      return b.onHeadersReceived(details, callback);
    });
    this.active = true;
  }

  disable() {
    if (!this.active) return;
    this.session.webRequest.onBeforeRequest(null);
    this.session.webRequest.onHeadersReceived(null);
    if (this.preloadId !== undefined) this.session.unregisterPreloadScript(this.preloadId);
    ipcMain.removeHandler(IPC_COSMETIC);
    ipcMain.removeHandler(IPC_MUTATION);
    this.active = false;
  }

  setEnabled(on) {
    settings.update({ adblock: { ...settings.get().adblock, enabled: Boolean(on) } });
    if (on) this.enable();
    else this.disable();
    this.emit('change');
  }

  /** Toggle "allow ads on this site" for the host of pageUrl. */
  setSiteAllowed(pageUrl, allowed) {
    const host = hostOf(pageUrl).replace(/^www\./, '');
    if (!host) return;
    const current = settings.get().adblock;
    const list = current.allowlist.filter((h) => h !== host);
    if (allowed) list.push(host);
    settings.update({ adblock: { ...current, allowlist: list } });
    this.emit('change');
  }

  resetTab(webContentsId) {
    this.blockedByTab.set(webContentsId, 0);
  }

  forgetTab(webContentsId) {
    this.blockedByTab.delete(webContentsId);
  }

  status(pageUrl, webContentsId) {
    return {
      enabled: settings.get().adblock.enabled,
      ready: Boolean(this.blocker),
      listSource: this.listSource,
      siteAllowed: this.isAllowlisted(pageUrl || ''),
      site: hostOf(pageUrl || '').replace(/^www\./, ''),
      blockedOnPage: this.blockedByTab.get(webContentsId) || 0,
      totalBlocked: this.totalBlocked,
    };
  }
}

module.exports = { AdBlock, hostMatches };
