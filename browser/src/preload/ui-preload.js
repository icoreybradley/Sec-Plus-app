'use strict';

/**
 * Bridge between the toolbar UI and the main process.
 *
 * contextBridge exposes a small, fixed set of functions as `window.harbor`.
 * The UI never gets raw access to ipcRenderer, so even a bug in the UI
 * can't send arbitrary messages to the main process.
 */

const { contextBridge, ipcRenderer } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const LISTEN = new Set(['state', 'focus-address', 'fullscreen']);

contextBridge.exposeInMainWorld('harbor', {
  on(channel, callback) {
    if (!LISTEN.has(channel)) throw new Error(`Unknown channel ${channel}`);
    const listener = (_event, data) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
  getState: call('state:get'),
  newTab: call('tab:new'),
  closeTab: call('tab:close'),
  activateTab: call('tab:activate'),
  go: call('nav:go'),
  back: call('nav:back'),
  forward: call('nav:forward'),
  reload: call('nav:reload'),
  stop: call('nav:stop'),
  setPanelWidth: call('ui:panel'),
  adblock: {
    setEnabled: call('adblock:set'),
    setSiteAllowed: call('adblock:site'),
  },
  vpn: {
    setEnabled: call('vpn:set'),
    save: call('vpn:save'),
    checkIp: call('vpn:check-ip'),
  },
  cast: {
    scan: call('cast:scan'),
    findMedia: call('cast:media'),
    start: call('cast:start'),
    control: call('cast:control'),
  },
});
