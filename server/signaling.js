import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { getClientIp } from './network.js';

const PAIR_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const PAIR_CODE_LENGTH = 6;
const PAIR_CODE_TTL_MS = 15 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 25_000;

export class SlidingWindowLimiter {
  constructor(maxRequests, windowMs) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
    this.buckets = new Map();
  }

  allow(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    let list = this.buckets.get(key);
    if (!list) {
      list = [];
      this.buckets.set(key, list);
    }
    while (list.length > 0 && list[0] <= cutoff) {
      list.shift();
    }
    if (list.length >= this.maxRequests) {
      return false;
    }
    list.push(now);
    return true;
  }

  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [key, list] of this.buckets.entries()) {
      while (list.length > 0 && list[0] <= cutoff) {
        list.shift();
      }
      if (list.length === 0) {
        this.buckets.delete(key);
      }
    }
  }
}

function generatePairCode() {
  const bytes = crypto.randomBytes(PAIR_CODE_LENGTH);
  let code = '';
  for (let i = 0; i < PAIR_CODE_LENGTH; i++) {
    code += PAIR_CODE_ALPHABET[bytes[i] % PAIR_CODE_ALPHABET.length];
  }
  return code;
}

function sanitizeText(value, maxLen = 40, fallback = 'Unknown Device') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
  return cleaned || fallback;
}

function sanitizePeerId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[a-zA-Z0-9_-]{8,64}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function normalizePairCode(code) {
  if (typeof code !== 'string') return '';
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

/**
 * Attach WebSocket signaling for QR/code pairing and pure WebRTC P2P signaling between paired devices.
 */
export function attachSignaling(server, { trustProxy = false, rateLimits = {} } = {}) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 512 * 1024 });

  /** @type {Map<string, object>} */
  const peers = new Map();
  /** @type {Map<string, { peerId: string, expiresAt: number }>} */
  const pairCodes = new Map();
  /** @type {Map<string, number>} */
  const connectionsByIp = new Map();

  const maxConnectionsPerIp = rateLimits.maxConnectionsPerIp ?? 50;
  const joinLimiter = new SlidingWindowLimiter(
    rateLimits.joinMax ?? 12,
    rateLimits.joinWindowMs ?? 60_000
  );
  const codeLimiter = new SlidingWindowLimiter(
    rateLimits.codeMax ?? 12,
    rateLimits.codeWindowMs ?? 60_000
  );
  const signalLimiter = new SlidingWindowLimiter(
    rateLimits.signalMax ?? 240,
    rateLimits.signalWindowMs ?? 10_000
  );

  function send(ws, type, payload = {}) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, ...payload }));
    }
  }

  function publicPeerInfo(peer) {
    return {
      peerId: peer.peerId,
      deviceName: peer.deviceName,
      deviceType: peer.deviceType,
      via: 'paired',
    };
  }

  function getVisiblePeers(targetPeer) {
    const visible = [];
    for (const pairedId of targetPeer.pairedPeers) {
      if (pairedId === targetPeer.peerId) continue;
      const other = peers.get(pairedId);
      if (other) {
        visible.push(publicPeerInfo(other));
      }
    }
    return visible;
  }

  function broadcastPeersFor(peerIds) {
    for (const id of peerIds) {
      const peer = peers.get(id);
      if (peer) {
        send(peer.ws, 'peers-update', { peers: getVisiblePeers(peer) });
      }
    }
  }

  function cleanupExpiredPairCodes() {
    const now = Date.now();
    for (const [code, entry] of pairCodes.entries()) {
      if (entry.expiresAt <= now || !peers.has(entry.peerId)) {
        pairCodes.delete(code);
      }
    }
  }

  function issuePairCode(peer) {
    cleanupExpiredPairCodes();
    if (peer.pairCode) {
      pairCodes.delete(peer.pairCode);
    }
    let code = generatePairCode();
    while (pairCodes.has(code)) {
      code = generatePairCode();
    }
    const expiresAt = Date.now() + PAIR_CODE_TTL_MS;
    peer.pairCode = code;
    pairCodes.set(code, { peerId: peer.peerId, expiresAt });
    send(peer.ws, 'pair-code', { code, expiresAt });
    return code;
  }

  function removePeer(peerId) {
    const peer = peers.get(peerId);
    if (!peer) return;

    peers.delete(peerId);
    if (peer.pairCode) {
      pairCodes.delete(peer.pairCode);
    }

    const affectedPaired = [];
    for (const otherId of peer.pairedPeers) {
      const other = peers.get(otherId);
      if (other) {
        other.pairedPeers.delete(peerId);
        affectedPaired.push(otherId);
      }
    }
    if (affectedPaired.length > 0) {
      broadcastPeersFor(affectedPaired);
    }
  }

  wss.on('connection', (ws, req) => {
    const clientIp = getClientIp(req, trustProxy);
    const activeForIp = connectionsByIp.get(clientIp) || 0;
    if (activeForIp >= maxConnectionsPerIp) {
      send(ws, 'error', { message: 'Too many connections from your network.' });
      ws.close(1008, 'Connection limit exceeded');
      return;
    }
    connectionsByIp.set(clientIp, activeForIp + 1);

    let activePeerId = null;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;

      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        send(ws, 'error', { message: 'Invalid JSON payload' });
        return;
      }

      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'ping') {
        send(ws, 'pong', { ts: Date.now() });
        return;
      }

      if (msg.type === 'hello') {
        const requestedId = sanitizePeerId(msg.peerId);
        const peerId = requestedId || crypto.randomUUID();

        // Replace stale connection atomically while preserving partner pairings
        if (peers.has(peerId)) {
          const stale = peers.get(peerId);
          const preservedPaired = new Set(stale.pairedPeers);
          if (stale.pairCode) {
            pairCodes.delete(stale.pairCode);
          }
          const peer = {
            peerId,
            deviceName: sanitizeText(msg.deviceName, 40, 'Device'),
            deviceType: sanitizeText(msg.deviceType, 20, 'desktop'),
            ws,
            pairCode: null,
            pairedPeers: preservedPaired,
          };
          peers.set(peerId, peer);
          activePeerId = peerId;
          stale.ws.terminate();
        } else {
          activePeerId = peerId;
          const peer = {
            peerId,
            deviceName: sanitizeText(msg.deviceName, 40, 'Device'),
            deviceType: sanitizeText(msg.deviceType, 20, 'desktop'),
            ws,
            pairCode: null,
            pairedPeers: new Set(),
          };
          peers.set(peerId, peer);
        }

        const peer = peers.get(peerId);
        // Re-link any known paired peer IDs that are currently online (for transfer resume after reconnect)
        if (Array.isArray(msg.knownPairedIds)) {
          for (const knownId of msg.knownPairedIds.slice(0, 20)) {
            const validId = sanitizePeerId(knownId);
            if (validId && validId !== peerId && peers.has(validId)) {
              const other = peers.get(validId);
              peer.pairedPeers.add(validId);
              other.pairedPeers.add(peerId);
            }
          }
        }

        send(ws, 'welcome', {
          peerId,
          deviceName: peer.deviceName,
          deviceType: peer.deviceType,
        });

        issuePairCode(peer);
        broadcastPeersFor([peerId, ...peer.pairedPeers]);
        return;
      }

      if (!activePeerId || !peers.has(activePeerId)) {
        send(ws, 'error', { message: 'Register with hello first' });
        return;
      }

      const peer = peers.get(activePeerId);

      switch (msg.type) {
        case 'update-profile': {
          peer.deviceName = sanitizeText(msg.deviceName, 40, peer.deviceName);
          peer.deviceType = sanitizeText(msg.deviceType, 20, peer.deviceType);
          broadcastPeersFor(peer.pairedPeers);
          break;
        }

        case 'create-pair-code': {
          if (!codeLimiter.allow(clientIp)) {
            send(ws, 'error', { message: 'Too many pairing code refreshes. Please wait a moment.' });
            return;
          }
          issuePairCode(peer);
          break;
        }

        case 'join-pair-code': {
          if (!joinLimiter.allow(clientIp)) {
            send(ws, 'pair-error', {
              code: normalizePairCode(msg.code),
              message: 'Too many pairing attempts. Please wait a minute.',
            });
            return;
          }
          cleanupExpiredPairCodes();
          const code = normalizePairCode(msg.code);
          const entry = pairCodes.get(code);
          if (!entry) {
            send(ws, 'pair-error', { code, message: 'Invalid or expired pairing code.' });
            return;
          }
          if (entry.peerId === peer.peerId) {
            send(ws, 'pair-error', { code, message: 'Cannot pair a device with itself.' });
            return;
          }
          const targetPeer = peers.get(entry.peerId);
          if (!targetPeer) {
            pairCodes.delete(code);
            send(ws, 'pair-error', { code, message: 'Target device is offline.' });
            return;
          }

          peer.pairedPeers.add(targetPeer.peerId);
          targetPeer.pairedPeers.add(peer.peerId);

          broadcastPeersFor([peer.peerId, targetPeer.peerId]);

          send(ws, 'pair-matched', {
            peer: publicPeerInfo(targetPeer),
            initiator: true,
          });
          send(targetPeer.ws, 'pair-matched', {
            peer: publicPeerInfo(peer),
            initiator: false,
          });
          break;
        }

        case 'unpair': {
          const targetId = sanitizePeerId(msg.peerId);
          if (!targetId) return;
          peer.pairedPeers.delete(targetId);
          const other = peers.get(targetId);
          if (other) {
            other.pairedPeers.delete(peer.peerId);
            send(other.ws, 'unpaired', { peerId: peer.peerId });
            broadcastPeersFor([targetId]);
          }
          send(ws, 'unpaired', { peerId: targetId });
          broadcastPeersFor([peer.peerId]);
          break;
        }

        case 'signal': {
          if (!signalLimiter.allow(peer.peerId)) {
            send(ws, 'error', { message: 'Signaling rate limit exceeded. Please wait briefly.' });
            return;
          }
          const toId = sanitizePeerId(msg.to);
          if (!toId) return;
          const target = peers.get(toId);
          if (!target) {
            send(ws, 'peer-offline', { peerId: toId });
            return;
          }
          const paired = peer.pairedPeers.has(toId) || target.pairedPeers.has(peer.peerId);
          if (!paired) {
            send(ws, 'error', { message: 'Peers must be paired to signal.' });
            return;
          }
          send(target.ws, 'signal', {
            from: peer.peerId,
            payload: msg.payload,
          });
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', () => {
      const count = connectionsByIp.get(clientIp) || 0;
      if (count <= 1) {
        connectionsByIp.delete(clientIp);
      } else {
        connectionsByIp.set(clientIp, count - 1);
      }
      if (activePeerId) {
        const current = peers.get(activePeerId);
        if (current && current.ws === ws) {
          removePeer(activePeerId);
        }
      }
    });
  });

  const heartbeatTimer = setInterval(() => {
    joinLimiter.prune();
    codeLimiter.prune();
    signalLimiter.prune();
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  server.on('close', () => {
    clearInterval(heartbeatTimer);
    for (const ws of wss.clients) {
      ws.terminate();
    }
    wss.close();
  });

  wss.on('close', () => {
    clearInterval(heartbeatTimer);
  });

  return { wss, peers, pairCodes };
}
