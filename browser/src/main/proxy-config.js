'use strict';

/**
 * VPN / proxy configuration (pure functions, no Electron here so it is easy
 * to unit-test).
 *
 * How this "VPN" works: Chromium, the engine inside Electron, can send every
 * request a tab makes through a proxy server. With SOCKS5, DNS lookups are
 * also done by the proxy (so your ISP does not see which sites you look up).
 *
 * It is fail-closed: when the switch is on we give Chromium ONLY the proxy,
 * never a "DIRECT" fallback. If the server is down, pages fail to load instead
 * of silently leaking your real IP. That is the "kill switch".
 */

const PLACEHOLDER_HOST = 'vpn.example.com';

const DEFAULT_PROXY = Object.freeze({
  enabled: false,
  scheme: 'socks5', // socks5 | http | https
  host: PLACEHOLDER_HOST,
  port: 1080,
  username: '',
  bypass: '<local>', // Chromium syntax: <local> = plain hostnames like "router"
});

const SCHEMES = new Set(['socks5', 'http', 'https']);

function isPlaceholder(cfg) {
  const host = String(cfg.host || '').toLowerCase();
  return host === PLACEHOLDER_HOST || host.endsWith('.example.com') || host === 'example.com';
}

/** Validate user input. Returns { ok, errors, value } with a cleaned value. */
function validateProxy(input) {
  const errors = [];
  const scheme = String(input.scheme || '').toLowerCase();
  if (!SCHEMES.has(scheme)) errors.push('Protocol must be SOCKS5, HTTP or HTTPS.');

  const host = String(input.host || '').trim();
  // Hostname or IPv4/IPv6 only: no spaces, slashes, semicolons or commas, which
  // could otherwise inject extra rules into Chromium's proxy-rule string.
  if (!host) errors.push('Server address is required.');
  else if (!/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)$/i.test(host)) errors.push('Server address has invalid characters.');

  const port = Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('Port must be a number from 1 to 65535.');

  const username = String(input.username || '').trim();
  if (username.length > 256) errors.push('Username is too long.');

  const bypass = String(input.bypass ?? '<local>').trim();
  if (/[^a-z0-9.,*<>:\-\s/[\]]/i.test(bypass)) errors.push('Bypass list has invalid characters.');

  return {
    ok: errors.length === 0,
    errors,
    value: { enabled: Boolean(input.enabled), scheme, host, port, username, bypass },
  };
}

/**
 * Build the object passed to Electron's session.setProxy().
 * Disabled -> 'system' (use the computer's normal network settings).
 */
function buildProxyConfig(cfg) {
  if (!cfg.enabled) return { mode: 'system' };
  return {
    mode: 'fixed_servers',
    proxyRules: `${cfg.scheme}://${cfg.host}:${cfg.port}`,
    proxyBypassRules: cfg.bypass || '',
  };
}

module.exports = { DEFAULT_PROXY, PLACEHOLDER_HOST, isPlaceholder, validateProxy, buildProxyConfig };
