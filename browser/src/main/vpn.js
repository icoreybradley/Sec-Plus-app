'use strict';

/**
 * The VPN switch. See proxy-config.js for how the routing works.
 *
 * Extra leak protection when it's on:
 *  - WebRTC (video calls, some trackers) can reveal your real IP by talking
 *    to servers directly over UDP. We set every tab to
 *    "disable_non_proxied_udp" so WebRTC must go through the proxy too.
 *  - Existing open connections are closed when you flip the switch, so no
 *    already-connected socket keeps using the old route.
 */

const { EventEmitter } = require('node:events');
const { app, net } = require('electron');
const settings = require('./settings');
const { validateProxy, buildProxyConfig, isPlaceholder } = require('./proxy-config');

class Vpn extends EventEmitter {
  async init(session) {
    this.session = session;
    const cfg = settings.get().proxy;
    // Never start up "on" with the placeholder server: nothing would load.
    if (cfg.enabled && isPlaceholder(cfg)) settings.update({ proxy: { ...cfg, enabled: false } });

    // Proxy servers that need a username/password ask for it here.
    app.on('login', (event, _webContents, _details, authInfo, callback) => {
      if (!authInfo.isProxy) return; // normal website logins: let the page handle it
      const { username } = settings.get().proxy;
      if (!username) return;
      event.preventDefault();
      callback(username, settings.getProxyPassword());
    });

    await this.apply();
  }

  get config() {
    return settings.get().proxy;
  }

  async apply() {
    await this.session.setProxy(buildProxyConfig(this.config));
    await this.session.closeAllConnections();
    this.emit('change');
  }

  /** WebRTC policy for a tab, matching the current VPN state. */
  webRtcPolicy() {
    return this.config.enabled ? 'disable_non_proxied_udp' : 'default';
  }

  async setEnabled(on) {
    const cfg = this.config;
    if (on && isPlaceholder(cfg)) {
      throw new Error('Add your VPN server first. The current server is a placeholder.');
    }
    settings.update({ proxy: { ...cfg, enabled: Boolean(on) } });
    await this.apply();
  }

  /** Save server settings from the VPN panel. password: undefined = keep. */
  async saveConfig(input, password) {
    const { ok, errors, value } = validateProxy({ ...input, enabled: this.config.enabled });
    if (!ok) return { ok, errors };
    if (value.enabled && isPlaceholder(value)) value.enabled = false;
    settings.update({ proxy: value });
    let stored;
    // No username means no login: also erase any saved password, so an old
    // password never lingers (an empty password box otherwise means "keep").
    if (!value.username) stored = settings.setProxyPassword('').stored;
    else if (password !== undefined) stored = settings.setProxyPassword(password).stored;
    await this.apply();
    return { ok: true, passwordStored: stored };
  }

  /** Ask a public "what is my IP" service, through the current route. */
  async checkIp() {
    const res = await net.fetch('https://api.ipify.org?format=json', {
      signal: AbortSignal.timeout(10000),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`IP check failed (${res.status})`);
    const { ip } = await res.json();
    if (typeof ip !== 'string' || ip.length > 64) throw new Error('Unexpected IP check response');
    return ip;
  }

  status() {
    const { enabled, scheme, host, port, username, bypass } = this.config;
    return {
      enabled,
      scheme,
      host,
      port,
      username,
      bypass,
      hasPassword: settings.hasProxyPassword(),
      placeholder: isPlaceholder(this.config),
    };
  }
}

module.exports = { Vpn };
