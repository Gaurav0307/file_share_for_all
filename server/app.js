import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { getLanAddresses, isLocalOrLanHost } from './network.js';
import { attachSignaling } from './signaling.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const JSQR_PATH = path.join(ROOT_DIR, 'node_modules', 'jsqr', 'dist', 'jsQR.js');

let cachedMeteredServers = null;
let cachedMeteredExpiresAt = 0;

export function buildIceServers(env = process.env) {
  const servers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  if (env.TURN_URL) {
    const turnEntry = { urls: env.TURN_URL.split(',').map((s) => s.trim()).filter(Boolean) };
    if (env.TURN_USER) turnEntry.username = env.TURN_USER;
    if (env.TURN_PASS) turnEntry.credential = env.TURN_PASS;
    servers.push(turnEntry);
  }
  return servers;
}

export async function resolveIceServers(env = process.env, fetchImpl = globalThis.fetch) {
  const base = buildIceServers(env);
  if (!env.METERED_DOMAIN || !env.METERED_API_KEY || typeof fetchImpl !== 'function') {
    return base;
  }

  const now = Date.now();
  if (cachedMeteredServers && now < cachedMeteredExpiresAt) {
    return [...base, ...cachedMeteredServers];
  }

  try {
    const domain = env.METERED_DOMAIN.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const url = `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(env.METERED_API_KEY)}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list)) {
        // Keep only TURN entries (we already include fast Google/Cloudflare STUN)
        const turnOnly = list.filter((entry) => {
          const urls = Array.isArray(entry?.urls) ? entry.urls : [entry?.urls];
          return urls.some((u) => typeof u === 'string' && u.startsWith('turn'));
        });
        cachedMeteredServers = turnOnly;
        cachedMeteredExpiresAt = now + 5 * 60 * 1000;
        return [...base, ...turnOnly];
      }
    }
  } catch {
    // Fall back to base STUN/TURN cleanly if Metered API is unreachable
  }
  return base;
}

export function createApp(options = {}) {
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === 'true';
  const app = express();

  if (trustProxy) {
    app.set('trust proxy', true);
  }

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  app.get('/api/config', async (req, res) => {
    const protocol = req.protocol || 'http';
    const hostHeader = req.get('host') || '';
    const isLocalHost = isLocalOrLanHost(hostHeader);

    let lanUrls = [];
    if (isLocalHost) {
      const portMatch = hostHeader.match(/:(\d+)$/);
      const rawPort = portMatch?.[1] || String(req.socket?.localPort || options.port || '');
      const omitPort = (protocol === 'http' && rawPort === '80') || (protocol === 'https' && rawPort === '443');
      const portSuffix = rawPort && !omitPort ? `:${rawPort}` : '';
      const lanIps = getLanAddresses().map((entry) => entry.address);
      lanUrls = lanIps.map((ip) => `${protocol}://${ip}${portSuffix}`);
    }

    const iceServers = await resolveIceServers();

    res.json({
      iceServers,
      lanUrls,
      hasTurn: Boolean(process.env.TURN_URL || (process.env.METERED_DOMAIN && process.env.METERED_API_KEY)),
    });
  });

  app.get('/api/qr', async (req, res) => {
    const text = typeof req.query.text === 'string' ? req.query.text.trim() : '';
    if (!text || text.length > 512) {
      res.status(400).json({ error: 'Query parameter "text" must be 1-512 characters.' });
      return;
    }

    try {
      const svg = await QRCode.toString(text, {
        type: 'svg',
        margin: 2,
        width: 260,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#0f172a',
          light: '#ffffff',
        },
      });
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(svg);
    } catch {
      res.status(500).json({ error: 'Failed to generate QR code' });
    }
  });

  app.get('/vendor/jsQR.js', (_req, res) => {
    if (!fs.existsSync(JSQR_PATH)) {
      res.status(404).send('// jsQR not found');
      return;
    }
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(JSQR_PATH);
  });

  app.use(express.static(PUBLIC_DIR, {
    etag: true,
    maxAge: 0,
  }));

  let server;
  if (options.tls?.key && options.tls?.cert) {
    server = https.createServer({ key: options.tls.key, cert: options.tls.cert }, app);
  } else {
    server = http.createServer(app);
  }

  const signaling = attachSignaling(server, {
    trustProxy,
    rateLimits: options.rateLimits,
  });

  return { app, server, signaling };
}
