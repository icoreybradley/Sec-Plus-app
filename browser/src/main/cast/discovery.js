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
const os = require('node:os');
const makeMdns = require('multicast-dns');
const { parseDescription, fetchText, AVT } = require('./dlna');
const { deviceName } = require('./roku');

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

/**
 * IPv4 addresses of this computer's network adapters (Wi-Fi, Ethernet, and
 * virtual ones like VPN or Hyper-V adapters).
 *
 * Why this matters: a multicast "search" packet only goes out ONE adapter.
 * If we let the OS choose, it picks the default route, which is the VPN
 * tunnel when a VPN is on, and the TVs on your Wi-Fi never hear it.
 * So we send the search out of every adapter.
 */
function localAddresses() {
  const out = new Set();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      const v4 = iface.family === 'IPv4' || iface.family === 4;
      if (v4 && !iface.internal) out.add(iface.address);
    }
  }
  return [...out];
}

/** Find Chromecasts. Resolves with [{ id, type, name, host, port }]. */
function discoverChromecasts(timeoutMs = 3000, addresses = localAddresses()) {
  return new Promise((resolve) => {
    const found = new Map();
    const onResponse = (res, rinfo) => {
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
        const str = Buffer.isBuffer(entry) ? entry.toString('utf8') : String(entry);
        if (str.startsWith('fn=')) name = str.slice(3);
        if (str.startsWith('id=')) id = str.slice(3);
      }
      found.set(id, {
        id: `cc:${id}`,
        type: 'chromecast',
        name: cleanName(name, instance.split('._googlecast')[0] || 'Chromecast'),
        host,
        port: (srv && srv.data.port) || 8009,
      });
    };

    // One mDNS socket per adapter (or the OS default if we found none).
    const instances = [];
    for (const address of addresses.length ? addresses : [null]) {
      try {
        const m = makeMdns(address ? { interface: address, bind: '0.0.0.0' } : {});
        m.on('error', () => {});
        m.on('warning', () => {});
        m.on('response', onResponse);
        instances.push(m);
      } catch {
        /* adapter can't do multicast: skip it */
      }
    }
    const query = () => {
      for (const m of instances) {
        try {
          m.query({ questions: [{ name: '_googlecast._tcp.local', type: 'PTR' }] });
        } catch {
          /* ignore */
        }
      }
    };
    query();
    const again = setTimeout(query, 1000); // UDP can drop packets: ask twice
    setTimeout(() => {
      clearTimeout(again);
      for (const m of instances) m.destroy();
      resolve([...found.values()]);
    }, timeoutMs);
  });
}

/**
 * Send an SSDP search for `st` out of every adapter and collect the answers.
 * Resolves with a Map of LOCATION url -> IP of the device that answered.
 * Only private-LAN devices whose LOCATION points back at themselves count.
 */
function ssdpSearch(st, timeoutMs, addresses, accept = () => true) {
  return new Promise((resolve) => {
    const locations = new Map();
    const onMessage = (buf, rinfo) => {
      const text = buf.toString('utf8', 0, Math.min(buf.length, 4096));
      const loc = /^location:\s*(\S+)/im.exec(text);
      if (!loc || !isPrivateIp(rinfo.address) || !accept(text)) return;
      try {
        const url = new URL(loc[1]);
        if (url.protocol === 'http:' && url.hostname === rinfo.address) locations.set(url.href, rinfo.address);
      } catch {
        /* ignore junk */
      }
    };
    const search = Buffer.from(
      'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\n' + `MX: 2\r\nST: ${st}\r\n\r\n`,
    );

    // One socket per adapter, each sending its search out of that adapter.
    const sockets = [];
    for (const address of addresses.length ? addresses : [null]) {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', () => {});
      socket.on('message', onMessage);
      const send = () => {
        try {
          socket.send(search, 1900, '239.255.255.250');
        } catch {
          /* socket closed */
        }
      };
      socket.bind(0, address || undefined, () => {
        try {
          if (address) socket.setMulticastInterface(address);
          socket.setMulticastTTL(2);
          send();
          setTimeout(send, 1000); // ask twice
        } catch {
          /* no multicast on this adapter */
        }
      });
      sockets.push(socket);
    }

    setTimeout(() => {
      for (const socket of sockets) {
        try {
          socket.close();
        } catch {
          /* already closed */
        }
      }
      resolve(locations);
    }, timeoutMs);
  });
}

/** Find DLNA renderers. Resolves with [{ id, type, name, host, controlUrl }]. */
async function discoverDlna(timeoutMs = 3000, addresses = localAddresses()) {
  const locations = await ssdpSearch(AVT, timeoutMs, addresses);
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
  return devices.filter(Boolean);
}

/** Find Rokus. Resolves with [{ id, type, name, host, baseUrl }]. */
async function discoverRoku(timeoutMs = 3000, addresses = localAddresses()) {
  const isRoku = (text) => /^(st|usn):.*roku:ecp/im.test(text);
  const locations = await ssdpSearch('roku:ecp', timeoutMs, addresses, isRoku);
  const devices = await Promise.all(
    [...locations].map(async ([location, host]) => {
      const baseUrl = new URL('/', location).href; // http://ip:8060/
      let name = 'Roku';
      try {
        const res = await fetchText(baseUrl + 'query/device-info', { timeoutMs: 3000 });
        if (res.ok) name = deviceName(res.text);
      } catch {
        /* keep the default name */
      }
      return { id: `roku:${baseUrl}`, type: 'roku', name: cleanName(name, 'Roku'), host, baseUrl };
    }),
  );
  return devices;
}

async function discoverAll(timeoutMs = 3000) {
  const [cc, dlna, roku] = await Promise.all([discoverChromecasts(timeoutMs), discoverDlna(timeoutMs), discoverRoku(timeoutMs)]);
  return [...cc, ...roku, ...dlna];
}

module.exports = { discoverAll, discoverChromecasts, discoverDlna, discoverRoku, ssdpSearch, isPrivateIp, cleanName, localAddresses };
