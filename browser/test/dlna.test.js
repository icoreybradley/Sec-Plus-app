'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { DlnaClient, parseDescription, escapeXml, tagText } = require('../src/main/cast/dlna');

const DESCRIPTION = `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0"><device>
  <friendlyName>Living Room TV &amp; Sound</friendlyName>
  <serviceList>
    <service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><controlURL>/rc</controlURL></service>
    <service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/upnp/control/AVTransport1</controlURL></service>
  </serviceList>
</device></root>`;

test('parseDescription finds the AVTransport control URL and name', () => {
  const info = parseDescription(DESCRIPTION, 'http://192.168.1.20:9197/dmr');
  assert.deepEqual(info, { name: 'Living Room TV & Sound', controlUrl: 'http://192.168.1.20:9197/upnp/control/AVTransport1' });
});

test('parseDescription rejects control URLs that point at another host', () => {
  const evil = DESCRIPTION.replace('/upnp/control/AVTransport1', 'http://10.0.0.99/steal');
  assert.equal(parseDescription(evil, 'http://192.168.1.20:9197/dmr'), null);
});

test('parseDescription ignores devices without AVTransport (e.g. routers)', () => {
  assert.equal(parseDescription('<root><friendlyName>Router</friendlyName></root>', 'http://192.168.1.1/'), null);
});

test('escapeXml blocks XML injection', () => {
  const hostile = 'https://x.org/a.mp4?</CurrentURI><Evil>1</Evil>&b=1';
  assert.equal(escapeXml(hostile).includes('<'), false);
  assert.equal(tagText(`<a>${escapeXml(hostile)}</a>`, 'a'), hostile);
});

test('DlnaClient sends SetAVTransportURI then Play to a fake TV', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      calls.push({ action: req.headers.soapaction, body });
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end('<s:Envelope><s:Body/></s:Envelope>');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const client = new DlnaClient(`http://127.0.0.1:${server.address().port}/ctl`);
    await client.load({ url: 'https://example.org/v.mp4?a=1&b=2', title: 'Cats <3', contentType: 'video/mp4' });
    await client.pause();
    await client.stop();
    assert.deepEqual(
      calls.map((c) => c.action),
      [
        '"urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI"',
        '"urn:schemas-upnp-org:service:AVTransport:1#Play"',
        '"urn:schemas-upnp-org:service:AVTransport:1#Pause"',
        '"urn:schemas-upnp-org:service:AVTransport:1#Stop"',
      ],
    );
    assert.match(calls[0].body, /<CurrentURI>https:\/\/example\.org\/v\.mp4\?a=1&amp;b=2<\/CurrentURI>/);
    assert.match(calls[0].body, /Cats &amp;lt;3/); // title escaped twice: DIDL inside SOAP
  } finally {
    server.close();
  }
});

test('DlnaClient surfaces the TV\'s error message', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(500);
    res.end('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>714</errorCode><errorDescription>Illegal MIME-type</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const client = new DlnaClient(`http://127.0.0.1:${server.address().port}/ctl`);
    await assert.rejects(client.play(), /Illegal MIME-type/);
  } finally {
    server.close();
  }
});
