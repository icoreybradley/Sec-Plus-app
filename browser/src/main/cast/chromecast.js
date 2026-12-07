'use strict';

/**
 * A minimal Chromecast sender (the "CastV2" protocol).
 *
 * Conversation with the TV, step by step:
 *   1. Open a TLS connection to the device on port 8009.
 *   2. CONNECT to the device itself ("receiver-0").
 *   3. LAUNCH Google's Default Media Receiver app (id CC1AD845). The device
 *      answers with a RECEIVER_STATUS listing the running app and its
 *      "transportId": the address to talk to that app.
 *   4. CONNECT to the app, then send LOAD with the video's URL. The TV
 *      downloads and plays the video itself; we're just the remote control.
 *   5. PLAY / PAUSE / STOP use the "mediaSessionId" from MEDIA_STATUS.
 *   6. Every 5 seconds we PING so the device knows we're still here.
 *
 * Security note: Chromecasts use a self-signed TLS certificate, so normal
 * certificate checks can't work. Traffic is still encrypted, but we can't
 * prove the device is genuine. That's acceptable on your home network, and
 * it's why we only connect to devices discovered on the local network.
 */

const tls = require('node:tls');
const { EventEmitter } = require('node:events');
const { encode, MessageReader } = require('./castmessage');

const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};
const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';
const SENDER = 'sender-harbor';
const RECEIVER = 'receiver-0';
const REQUEST_TIMEOUT_MS = 10000;
const MEDIA_ERRORS = new Set(['LOAD_FAILED', 'LOAD_CANCELLED', 'INVALID_REQUEST', 'INVALID_PLAYER_STATE']);

class ChromecastClient extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this.nextRequestId = 1;
    this.pending = new Map(); // requestId -> { resolve, reject, timer }
    this.transportId = null;
    this.sessionId = null;
    this.mediaSessionId = null;
  }

  connect(host, port = 8009, { timeoutMs = 8000 } = {}) {
    return new Promise((resolve, reject) => {
      const socket = tls.connect({ host, port, rejectUnauthorized: false, timeout: timeoutMs });
      const fail = (err) => {
        socket.destroy();
        reject(err);
      };
      socket.once('timeout', () => fail(new Error('Timed out connecting to the Chromecast')));
      socket.once('error', fail);
      socket.once('secureConnect', () => {
        socket.removeListener('error', fail);
        socket.setTimeout(0);
        this.socket = socket;
        const reader = new MessageReader((msg) => this.handle(msg));
        socket.on('data', (chunk) => {
          try {
            reader.push(chunk);
          } catch (err) {
            this.emit('error', err);
            this.close();
          }
        });
        socket.on('error', (err) => this.emit('error', err));
        socket.on('close', () => this.cleanup());
        this.send(NS.connection, RECEIVER, { type: 'CONNECT' });
        this.heartbeat = setInterval(() => this.send(NS.heartbeat, RECEIVER, { type: 'PING' }), 5000);
        resolve();
      });
    });
  }

  send(namespace, destinationId, payload) {
    if (!this.socket || this.socket.destroyed) throw new Error('Not connected to a Chromecast');
    this.socket.write(encode({ sourceId: SENDER, destinationId, namespace, payload }));
  }

  /** Send a message that expects a reply with the same requestId. */
  request(namespace, destinationId, payload) {
    const requestId = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`Chromecast did not answer ${payload.type}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.send(namespace, destinationId, { ...payload, requestId });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err);
      }
    });
  }

  handle(msg) {
    let data;
    try {
      data = JSON.parse(msg.payloadUtf8 || '{}');
    } catch {
      return; // ignore malformed JSON from the device
    }
    if (msg.namespace === NS.heartbeat && data.type === 'PING') {
      this.send(NS.heartbeat, msg.sourceId, { type: 'PONG' });
      return;
    }
    if (msg.namespace === NS.connection && data.type === 'CLOSE' && msg.sourceId === this.transportId) {
      this.transportId = null;
      this.emit('status', { state: 'IDLE', reason: 'App closed on the TV' });
      return;
    }
    if (msg.namespace === NS.media && data.type === 'MEDIA_STATUS' && Array.isArray(data.status) && data.status[0]) {
      const s = data.status[0];
      if (s.mediaSessionId) this.mediaSessionId = s.mediaSessionId;
      this.emit('status', { state: s.playerState, idleReason: s.idleReason, currentTime: s.currentTime });
    }
    const waiter = data.requestId ? this.pending.get(data.requestId) : null;
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(data.requestId);
      if (MEDIA_ERRORS.has(data.type) || data.type === 'LAUNCH_ERROR') {
        waiter.reject(new Error(`Chromecast refused: ${data.type}${data.reason ? ` (${data.reason})` : ''}`));
      } else {
        waiter.resolve(data);
      }
    }
  }

  async launchMediaReceiver() {
    const status = await this.request(NS.receiver, RECEIVER, { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER });
    const apps = (status.status && status.status.applications) || [];
    const appInfo = apps.find((a) => a.appId === DEFAULT_MEDIA_RECEIVER);
    if (!appInfo || !appInfo.transportId) throw new Error('Chromecast did not start the media player');
    this.transportId = appInfo.transportId;
    this.sessionId = appInfo.sessionId;
    this.send(NS.connection, this.transportId, { type: 'CONNECT' });
  }

  async load({ url, contentType, title, startTime = 0 }) {
    if (!this.transportId) await this.launchMediaReceiver();
    const reply = await this.request(NS.media, this.transportId, {
      type: 'LOAD',
      autoplay: true,
      currentTime: startTime,
      media: {
        contentId: url,
        contentType,
        streamType: 'BUFFERED',
        metadata: { metadataType: 0, title: title || 'Harbor' },
      },
    });
    const s = reply.status && reply.status[0];
    if (s && s.mediaSessionId) this.mediaSessionId = s.mediaSessionId;
    return reply;
  }

  mediaCommand(type) {
    if (!this.transportId || !this.mediaSessionId) throw new Error('Nothing is playing');
    return this.request(NS.media, this.transportId, { type, mediaSessionId: this.mediaSessionId });
  }

  play() {
    return this.mediaCommand('PLAY');
  }

  pause() {
    return this.mediaCommand('PAUSE');
  }

  /** Stop playback and close the media app on the TV. */
  async stop() {
    if (this.sessionId) {
      await this.request(NS.receiver, RECEIVER, { type: 'STOP', sessionId: this.sessionId }).catch(() => {});
    }
    this.transportId = null;
    this.sessionId = null;
    this.mediaSessionId = null;
  }

  cleanup() {
    clearInterval(this.heartbeat);
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('Chromecast connection closed'));
    }
    this.pending.clear();
    if (this.socket) {
      this.socket = null;
      this.emit('close');
    }
  }

  close() {
    if (this.socket) {
      this.socket.destroy();
      this.cleanup();
    }
  }
}

module.exports = { ChromecastClient, NS, DEFAULT_MEDIA_RECEIVER };
