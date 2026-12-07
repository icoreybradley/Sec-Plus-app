'use strict';

/**
 * Finding TVs on your network.
 *
 *  - Chromecast / Google TV: mDNS (multicast DNS). We broadcast "who offers
 *    _googlecast._tcp.local?" and devices answer with their name and port.
 *  - DLNA smart TVs: SSDP. We send an "M-SEARCH" UDP packet to the multicast
 *    address 239.255.255.250:1900 and TVs answer with a LOCATION header
 *    pointing at their description XML.
 *
 * Security: anyone on the network can answer these broadcasts, so we only
 * accept devices with private (LAN) IP addresses, and a DLNA device's
 * LOCATION must point back at the same IP that answered.
 */

const dgram = require('node:dgram');
const net = require('node:net');
const makeMdns = require('multicast-dns');
const { parseDescription, fetchText, AVT } = require('./dlna');

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    return v === '::1' || v.startsWith('fe80:') || v.startsWith('fc') || v.startsWith('fd');
  }
  return false;
}

function cleanName(s, fallback) {
  // Device names are shown in our UI: strip control characters, cap length.
  const name = String(s || '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (name || fallback).slice(0, 80);
}

/** Find Chromecasts. Resolves with [{ id, type, name, host, port }]. */
function discoverChromecasts(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const found = new Map();
    let mdns;
    try {
      mdns = makeMdns();
    } catch {
      resolve([]);
      return;
    }
    mdns.on('error', () => {});
    mdns.on('response', (res, rinfo) => {
      const records = [...(res.answers || []), ...(res.additionals || [])];
      const ptr = records.find((r) => r.type === 'PTR' && r.name === '_googlecast._tcp.local');
      if (!ptr) return;
      const instance = ptr.data;
      const srv = records.find((r) => r.type === 'SRV' && r.name === instance);
      const txt = records.find((r) => r.type === 'TXT' && r.name === instance);
      const a = srv && records.find((r) => r.type === 'A' && r.name === srv.data.target);
      const host = a ? a.data : rinfo.address;
      if (!isPrivateIp(host)) return;

      let name = '';
      let id = instance;
      for (const entry of (txt && txt.data) || []) {
        const s = Buffer.isBuffer(entry) ? entry.toString('utf8') : String(entry);
        if (s.startsWith('fn=')) name = s.slice(3);
        if (s.startsWith('id=')) id = s.slice(3);
      }
      found.set(id, {
        id: `cc:${id}`,
        type: 'chromecast',
        name: cleanName(name, instance.split('._googlecast')[0] || 'Chromecast'),
        host,
        port: (srv && srv.data.port) || 8009,
      });
    });
    mdns.query({ questions: [{ name: '_googlecast._tcp.local', type: 'PTR' }] });
    setTimeout(() => {
      mdns.destroy();
      resolve([...found.values()]);
    }, timeoutMs);
  });
}

/** Find DLNA renderers. Resolves with [{ id, type, name, host, controlUrl }]. */
function discoverDlna(timeoutMs = 3000) {
  return new Promise((resolve) => {
    const locations = new Map(); // location -> responder ip
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', () => {});
    socket.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8', 0, Math.min(buf.length, 4096));
      const loc = /^location:\s*(\S+)/im.exec(text);
      if (!loc || !isPrivateIp(rinfo.address)) return;
      try {
        const url = new URL(loc[1]);
        if (url.protocol === 'http:' && url.hostname === rinfo.address) locations.set(url.href, rinfo.address);
      } catch {
        /* ignore junk */
      }
    });
    const search = Buffer.from(
      'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\n' +
        `MX: 2\r\nST: ${AVT}\r\n\r\n`,
    );
    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(2);
        socket.send(search, 1900, '239.255.255.250');
      } catch {
        /* no multicast route: nothing will be found */
      }
    });
    setTimeout(async () => {
      socket.close();
      const devices = await Promise.all(
        [...locations].map(async ([location, host]) => {
          try {
            const res = await fetchText(location, { timeoutMs: 3000 });
            const info = res.ok && parseDescription(res.text, location);
            if (!info) return null;
            return { id: `dlna:${location}`, type: 'dlna', name: cleanName(info.name, 'Smart TV'), host, controlUrl: info.controlUrl };
          } catch {
            return null;
          }
        }),
      );
      resolve(devices.filter(Boolean));
    }, timeoutMs);
  });
}

async function discoverAll(timeoutMs = 3000) {
  const [cc, dlna] = await Promise.all([discoverChromecasts(timeoutMs), discoverDlna(timeoutMs)]);
  return [...cc, ...dlna];
}

module.exports = { discoverAll, discoverChromecasts, discoverDlna, isPrivateIp, cleanName };
