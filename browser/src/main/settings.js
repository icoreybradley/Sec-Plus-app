'use strict';

/**
 * Tiny JSON settings store kept in Electron's per-user data folder.
 *
 * The proxy password is NOT stored in plain text: Electron's safeStorage
 * encrypts it with the operating system's keychain (Keychain on macOS,
 * DPAPI on Windows, libsecret/kwallet on Linux). If no keychain is available
 * the password is kept in memory only for this session.
 */

const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');
const { DEFAULT_PROXY } = require('./proxy-config');

const DEFAULTS = {
  adblock: { enabled: true, allowlist: [] },
  proxy: { ...DEFAULT_PROXY },
  proxyPasswordEnc: '', // base64 of encrypted bytes
  homepage: 'https://duckduckgo.com/',
};

let cache = null;
let memoryPassword = '';

function file() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function load() {
  if (cache) return cache;
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    /* first run or unreadable file: use defaults */
  }
  cache = {
    ...DEFAULTS,
    ...saved,
    adblock: { ...DEFAULTS.adblock, ...(saved.adblock || {}) },
    proxy: { ...DEFAULTS.proxy, ...(saved.proxy || {}) },
  };
  return cache;
}

function save() {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  // Write to a temp file then rename, so a crash never leaves half a file.
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file());
}

function get() {
  return load();
}

function update(patch) {
  load();
  Object.assign(cache, patch);
  save();
  return cache;
}

function setProxyPassword(password) {
  load();
  if (!password) {
    memoryPassword = '';
    cache.proxyPasswordEnc = '';
    save();
    return { stored: 'none' };
  }
  if (safeStorage.isEncryptionAvailable()) {
    cache.proxyPasswordEnc = safeStorage.encryptString(password).toString('base64');
    memoryPassword = '';
    save();
    return { stored: 'encrypted' };
  }
  memoryPassword = password;
  return { stored: 'memory' };
}

function getProxyPassword() {
  load();
  if (memoryPassword) return memoryPassword;
  if (!cache.proxyPasswordEnc) return '';
  try {
    return safeStorage.decryptString(Buffer.from(cache.proxyPasswordEnc, 'base64'));
  } catch {
    return '';
  }
}

function hasProxyPassword() {
  return Boolean(memoryPassword || load().proxyPasswordEnc);
}

module.exports = { get, update, setProxyPassword, getProxyPassword, hasProxyPassword };
