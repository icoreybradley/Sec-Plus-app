'use strict';

/**
 * Address-bar logic: turn whatever the user typed into a safe URL.
 *
 * Security note: we only ever navigate to http:, https: and about:blank from
 * the address bar. Schemes like `javascript:`, `file:` and `data:` are classic
 * attack vectors (script injection, reading local files, phishing pages that
 * fake a real site), so typing them becomes a search instead.
 */

const SEARCH_URL = 'https://duckduckgo.com/?q=';
const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

function looksLikeHost(text) {
  if (/\s/.test(text)) return false;
  if (/^localhost(:\d+)?(\/|$)/i.test(text)) return true;
  // IPv4 address, optional port/path
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(text)) return true;
  // something.tld with a 2+ letter TLD
  return /^[^/?#:]+\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(text);
}

/** Returns a URL string that is always safe to load in a tab. */
function normalizeInput(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return 'about:blank';
  if (text === 'about:blank') return text;

  // Already has a scheme?
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !looksLikeHost(text)) {
    try {
      const url = new URL(text);
      if (ALLOWED_SCHEMES.has(url.protocol)) return url.href;
    } catch {
      /* fall through to search */
    }
    return SEARCH_URL + encodeURIComponent(text);
  }

  if (looksLikeHost(text)) {
    const local = /^(localhost|127\.|10\.|192\.168\.)/i.test(text);
    try {
      return new URL((local ? 'http://' : 'https://') + text).href;
    } catch {
      /* fall through */
    }
  }
  return SEARCH_URL + encodeURIComponent(text);
}

/** True for URLs a tab may navigate to (links, redirects, window.open). */
function isNavigableUrl(url) {
  try {
    const u = new URL(url);
    return ALLOWED_SCHEMES.has(u.protocol) || url === 'about:blank';
  } catch {
    return false;
  }
}

module.exports = { normalizeInput, isNavigableUrl, SEARCH_URL };
