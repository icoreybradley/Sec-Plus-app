'use strict';

/**
 * DLNA / UPnP casting for smart TVs (Samsung, LG, Sony, many others).
 *
 * How it works:
 *   - Discovery (see discovery.js) gives us the TV's "description" URL.
 *   - That XML file lists the TV's services. We need the AVTransport service
 *     and its controlURL: the address we send commands to.
 *   - Commands are SOAP: small XML documents POSTed over HTTP.
 *     SetAVTransportURI("here is a video URL"), then Play / Pause / Stop.
 *
 * Security notes:
 *   - Every value we put into XML is escaped (escapeXml). Otherwise a video
 *     URL or title containing "<" or "&" could inject extra XML commands,
 *     the same idea as SQL injection.
 *   - We don't use a full XML library (the popular ones have had
 *     prototype-pollution bugs). Device descriptions are simple, so a few
 *     careful regular expressions are enough, and their results are only
 *     ever treated as plain strings.
 *   - Control URLs must stay on the same device that answered discovery,
 *     so a hostile device can't point us at some other server.
 */

const AVT = 'urn:schemas-upnp-org:service:AVTransport:1';
const MAX_XML = 256 * 1024;

function escapeXml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Text content of the first <tag>…</tag> (namespace prefixes allowed). */
function tagText(xml, tag) {
  const m = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'i').exec(xml);
  return m ? unescapeXml(m[1].trim()) : '';
}

async function fetchText(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs || 5000), redirect: 'error' });
  const text = await res.text();
  if (text.length > MAX_XML) throw new Error('Device response too large');
  return { ok: res.ok, status: res.status, text };
}

/**
 * Read a device description and return { name, controlUrl } or null if the
 * device can't play media (no AVTransport service).
 */
function parseDescription(xml, location) {
  const name = tagText(xml, 'friendlyName') || 'Smart TV';
  const services = xml.match(/<(?:[\w-]+:)?service\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?service>/gi) || [];
  const avt = services.find((s) => tagText(s, 'serviceType').startsWith('urn:schemas-upnp-org:service:AVTransport:'));
  if (!avt) return null;
  const controlPath = tagText(avt, 'controlURL');
  if (!controlPath) return null;

  const base = new URL(location);
  const controlUrl = new URL(controlPath, tagText(xml, 'URLBase') || base);
  // Stay on the same device and plain HTTP: no redirection elsewhere.
  if (controlUrl.hostname !== base.hostname || controlUrl.protocol !== 'http:') return null;
  return { name: name.slice(0, 80), controlUrl: controlUrl.href };
}

function soapEnvelope(action, argsXml) {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${AVT}">${argsXml}</u:${action}></s:Body></s:Envelope>`
  );
}

/** DIDL-Lite is the metadata format TVs expect alongside the URL. */
function didlMetadata({ url, title, contentType }) {
  const kind = contentType.startsWith('audio/') ? 'audioItem.musicTrack' : 'videoItem';
  const didl =
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    `<item id="0" parentID="-1" restricted="1"><dc:title>${escapeXml(title)}</dc:title>` +
    `<upnp:class>object.item.${kind}</upnp:class>` +
    `<res protocolInfo="http-get:*:${escapeXml(contentType)}:*">${escapeXml(url)}</res></item></DIDL-Lite>`;
  // The metadata is itself XML placed inside XML, so it is escaped once more.
  return escapeXml(didl);
}

class DlnaClient {
  constructor(controlUrl) {
    this.controlUrl = controlUrl;
  }

  async action(action, argsXml) {
    const res = await fetchText(this.controlUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${AVT}#${action}"`,
      },
      body: soapEnvelope(action, argsXml),
    });
    if (!res.ok) {
      const detail = tagText(res.text, 'errorDescription') || `HTTP ${res.status}`;
      throw new Error(`TV refused ${action}: ${detail}`);
    }
    return res.text;
  }

  async load({ url, title = 'Harbor', contentType = 'video/mp4' }) {
    await this.action(
      'SetAVTransportURI',
      `<InstanceID>0</InstanceID><CurrentURI>${escapeXml(url)}</CurrentURI>` +
        `<CurrentURIMetaData>${didlMetadata({ url, title, contentType })}</CurrentURIMetaData>`,
    );
    await this.play();
  }

  play() {
    return this.action('Play', '<InstanceID>0</InstanceID><Speed>1</Speed>');
  }

  pause() {
    return this.action('Pause', '<InstanceID>0</InstanceID>');
  }

  stop() {
    return this.action('Stop', '<InstanceID>0</InstanceID>');
  }

  close() {}
}

module.exports = { DlnaClient, parseDescription, fetchText, escapeXml, unescapeXml, tagText, soapEnvelope, AVT };
