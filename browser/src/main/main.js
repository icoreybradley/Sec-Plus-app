'use strict';

/**
 * Harbor's main process: the "brain" of the browser.
 *
 * Electron apps have two kinds of processes:
 *   - main (this file): full Node.js access. Owns windows, tabs, network
 *     settings, the ad blocker, the VPN switch and casting.
 *   - renderers: the toolbar UI (src/renderer) and every website tab. These
 *     are sandboxed and can only ask main to do things through IPC
 *     (inter-process communication) messages.
 */

const path = require('node:path');
const { app, BrowserWindow, Menu, ipcMain, session } = require('electron');
const settings = require('./settings');
const { Tabs } = require('./tabs');
const { AdBlock } = require('./adblock');
const { Vpn } = require('./vpn');
const { CastManager } = require('./cast');
const { MediaSniffer } = require('./cast/media-sniffer');
const { normalizeInput } = require('./url');

const UI_FILE = path.join(__dirname, '..', 'renderer', 'index.html');

let win;
let tabs;
const adblock = new AdBlock();
const vpn = new Vpn();
const cast = new CastManager();
let sniffer; // MediaSniffer: needs the session, so it's created once the app is ready

// Only one Harbor window process at a time.
if (!app.requestSingleInstanceLock()) app.quit();

/* ---------------- privacy & security defaults for all sites ---------------- */

function hardenSession(ses) {
  // Websites get only harmless permissions. Camera, mic, location,
  // notifications etc. are denied (a prompt UI can be added later).
  const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED.has(permission));
  // Ask sites not to track (and Global Privacy Control, which has legal weight in some places).
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders['Sec-GPC'] = '1';
    details.requestHeaders.DNT = '1';
    callback({ requestHeaders: details.requestHeaders });
  });
}

/* ------------------------------ state for UI ------------------------------ */

function snapshot() {
  const wc = tabs.activeContents;
  return {
    tabs: tabs.list(),
    activeId: tabs.activeId,
    adblock: adblock.status(wc ? tabs.displayUrl(tabs.active) : '', tabs.activeId),
    vpn: vpn.status(),
    cast: cast.status(),
  };
}

let pushPending = false;
function pushState() {
  if (pushPending || !win || win.isDestroyed()) return;
  pushPending = true;
  setImmediate(() => {
    pushPending = false;
    if (win && !win.isDestroyed()) win.webContents.send('state', snapshot());
  });
}

/* ------------------------------ IPC handlers ------------------------------ */

/** Security: only our own toolbar UI may call these, never a website. */
function assertFromUi(event) {
  if (!win || event.sender !== win.webContents || !event.senderFrame || !event.senderFrame.url.startsWith('file://')) {
    throw new Error('Blocked IPC from an untrusted page');
  }
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    assertFromUi(event);
    return fn(...args);
  });
}

function registerIpc() {
  handle('state:get', () => snapshot());
  handle('tab:new', (url) => tabs.create(url ? normalizeInput(url) : settings.get().homepage));
  handle('tab:close', (id) => tabs.close(Number(id)));
  handle('tab:activate', (id) => tabs.activate(Number(id)));
  handle('nav:go', (text) => {
    const wc = tabs.activeContents;
    if (wc) wc.loadURL(normalizeInput(text)).catch(() => {});
  });
  handle('nav:back', () => tabs.activeContents?.navigationHistory.goBack());
  handle('nav:forward', () => tabs.activeContents?.navigationHistory.goForward());
  handle('nav:reload', () => tabs.activeContents?.reload());
  handle('nav:stop', () => tabs.activeContents?.stop());
  handle('ui:panel', (width) => tabs.setPanelWidth(width));

  handle('adblock:set', (on) => adblock.setEnabled(Boolean(on)));
  handle('adblock:site', (allowed) => {
    const wc = tabs.activeContents;
    if (!wc) return;
    adblock.setSiteAllowed(tabs.displayUrl(tabs.active), Boolean(allowed));
    wc.reload();
  });

  handle('vpn:set', async (on) => {
    await vpn.setEnabled(Boolean(on));
    tabs.activeContents?.reload();
  });
  handle('vpn:save', (cfg, password) => {
    if (!cfg || typeof cfg !== 'object') throw new Error('Invalid settings');
    return vpn.saveConfig(cfg, typeof password === 'string' ? password : undefined);
  });
  handle('vpn:check-ip', () => vpn.checkIp());

  handle('cast:scan', () => cast.scan().then(() => cast.status()));
  // Videos in the page's frames + what the tab downloaded (HLS/DASH playlists behind "blob:" players).
  handle('cast:media', () => (tabs.activeContents ? cast.findMedia(tabs.activeContents, sniffer?.snapshot(tabs.activeId) ?? []) : { media: [], blobOnly: 0 }));
  handle('cast:start', async (deviceId, media) => {
    if (!media || typeof media.url !== 'string') throw new Error('Pick a video first');
    const clean = {
      url: media.url,
      contentType: String(media.contentType || 'video/mp4').slice(0, 64),
      title: String(media.title || '').slice(0, 120),
      time: Math.max(0, Number(media.time) || 0),
    };
    await cast.cast(String(deviceId), clean, tabs.activeContents);
  });
  handle('cast:control', (action) => cast.control(String(action)));
}

/* --------------------------------- menu --------------------------------- */

function buildMenu() {
  const send = (msg) => () => win && win.webContents.send(msg);
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => tabs.create(settings.get().homepage) },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => tabs.close(tabs.activeId) },
        { label: 'Open Location', accelerator: 'CmdOrCtrl+L', click: () => { win.webContents.focus(); send('focus-address')(); } },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => tabs.activeContents?.reload() },
        { label: 'Back', accelerator: process.platform === 'darwin' ? 'Cmd+[' : 'Alt+Left', click: () => tabs.activeContents?.navigationHistory.goBack() },
        { label: 'Forward', accelerator: process.platform === 'darwin' ? 'Cmd+]' : 'Alt+Right', click: () => tabs.activeContents?.navigationHistory.goForward() },
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: () => tabs.cycle(1) },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: () => tabs.cycle(-1) },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => zoom(0.5) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => zoom(-0.5) },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => tabs.activeContents?.setZoomLevel(0) },
        { type: 'separator' },
        { label: 'Developer Tools (page)', accelerator: 'F12', click: () => tabs.activeContents?.toggleDevTools() },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function zoom(step) {
  const wc = tabs.activeContents;
  if (wc) wc.setZoomLevel(wc.getZoomLevel() + step);
}

/* -------------------------------- startup -------------------------------- */

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 360,
    title: 'Harbor',
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'ui-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // The toolbar UI must never navigate away or open windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.loadFile(UI_FILE);

  tabs = new Tabs(win, { adblock, vpn, sniffer });
  tabs.on('change', pushState);
  tabs.on('fullscreen', (on) => win.webContents.send('fullscreen', on));
  win.on('closed', () => {
    win = null;
  });
  return win;
}

app.whenReady().then(async () => {
  const ses = session.defaultSession;
  hardenSession(ses);
  // Before createWindow(): Tabs gets the sniffer, and it should see the very
  // first page's traffic.
  sniffer = new MediaSniffer(ses);
  registerIpc();
  buildMenu();
  createWindow();

  await vpn.init(ses);
  // Ad blocker first, so the first page is already filtered.
  await adblock.init(ses).catch((err) => console.error('[adblock] init failed', err));
  const startUrl = process.argv.find((a) => /^https?:\/\//.test(a));
  tabs.create(startUrl || settings.get().homepage);

  for (const emitter of [adblock, vpn, cast]) emitter.on('change', pushState);
  adblock.on('blocked', (id) => {
    if (id === tabs.activeId) pushState();
  });
});

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('window-all-closed', () => {
  cast.stop().catch(() => {});
  app.quit();
});

// Never let any part of the app open new Electron windows or non-web links.
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
});
