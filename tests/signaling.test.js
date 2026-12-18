import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createApp, resolveIceServers } from '../server/app.js';
import { ensureSelfSignedCert } from '../server/https.js';
import { SlidingWindowLimiter } from '../server/signaling.js';

function connectWs(port, forwardedIp) {
  return new Promise((resolve, reject) => {
    const headers = forwardedIp ? { 'x-forwarded-for': forwardedIp } : {};
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
    const inbox = [];
    const waiters = [];

    ws.on('message', (raw, isBinary) => {
      const msg = isBinary ? { type: '__binary__', data: Buffer.from(raw) } : JSON.parse(raw.toString());
      const idx = waiters.findIndex((w) => w.predicate(msg));
      if (idx !== -1) {
        const [w] = waiters.splice(idx, 1);
        w.resolve(msg);
      } else {
        inbox.push(msg);
      }
    });

    ws.waitFor = (predicate, timeoutMs = 3000) => {
      const existingIdx = inbox.findIndex(predicate);
      if (existingIdx !== -1) {
        return Promise.resolve(inbox.splice(existingIdx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('Timed out waiting for WS message')), timeoutMs);
        waiters.push({
          predicate,
          resolve: (m) => {
            clearTimeout(timer);
            res(m);
          },
        });
      });
    };

    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

test('HTTP endpoints (/api/health, /api/config, /api/qr, /vendor/jsQR.js) work properly', async () => {
  const { server } = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.status, 'ok');

    const cfg = await fetch(`http://127.0.0.1:${port}/api/config`);
    assert.equal(cfg.status, 200);
    const cfgBody = await cfg.json();
    assert.ok(Array.isArray(cfgBody.iceServers));
    assert.ok(cfgBody.iceServers.length >= 1);

    const qr = await fetch(`http://127.0.0.1:${port}/api/qr?text=${encodeURIComponent('http://localhost/?pair=A7K9M2')}`);
    assert.equal(qr.status, 200);
    assert.match(qr.headers.get('content-type'), /image\/svg\+xml/);
    const svg = await qr.text();
    assert.ok(svg.includes('<svg'));

    const badQr = await fetch(`http://127.0.0.1:${port}/api/qr`);
    assert.equal(badQr.status, 400);

    const jsQrRes = await fetch(`http://127.0.0.1:${port}/vendor/jsQR.js`);
    assert.equal(jsQrRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Only paired devices are visible, signaling is restricted to paired peers, and unpair removes them', async () => {
  const { server } = createApp({ trustProxy: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let alice;
  let bobSameIp;
  let carolInternet;

  try {
    // Alice and Bob share public IP 198.51.100.10, but nearby auto-discovery is disabled
    alice = await connectWs(port, '198.51.100.10');
    alice.send(JSON.stringify({ type: 'hello', peerId: 'alice_peer_1', deviceName: 'Alice Laptop', deviceType: 'desktop' }));
    await alice.waitFor((m) => m.type === 'welcome');
    const aliceCodeMsg = await alice.waitFor((m) => m.type === 'pair-code');
    assert.equal(aliceCodeMsg.code.length, 6);

    bobSameIp = await connectWs(port, '198.51.100.10');
    bobSameIp.send(JSON.stringify({ type: 'hello', peerId: 'bob_peer_002', deviceName: 'Bob Phone', deviceType: 'mobile' }));
    await bobSameIp.waitFor((m) => m.type === 'welcome');

    const bobInitialPeers = await bobSameIp.waitFor((m) => m.type === 'peers-update');
    assert.equal(bobInitialPeers.peers.length, 0);

    // Unpaired signaling from Bob -> Alice (even on same IP) must be blocked
    bobSameIp.send(JSON.stringify({ type: 'signal', to: 'alice_peer_1', payload: { test: 1 } }));
    const bobBlocked = await bobSameIp.waitFor((m) => m.type === 'error');
    assert.match(bobBlocked.message, /must be paired/i);

    // Carol is on cellular 203.0.113.77 (different network)
    carolInternet = await connectWs(port, '203.0.113.77');
    carolInternet.send(JSON.stringify({ type: 'hello', peerId: 'carol_peer_3', deviceName: 'Carol Tablet', deviceType: 'tablet' }));
    await carolInternet.waitFor((m) => m.type === 'welcome');

    // Carol pairs with Alice using Alice's 6-char pairing code
    carolInternet.send(JSON.stringify({ type: 'join-pair-code', code: aliceCodeMsg.code }));
    const carolMatched = await carolInternet.waitFor((m) => m.type === 'pair-matched');
    const aliceMatched = await alice.waitFor((m) => m.type === 'pair-matched');
    assert.equal(carolMatched.peer.peerId, 'alice_peer_1');
    assert.equal(carolMatched.initiator, true);
    assert.equal(aliceMatched.peer.peerId, 'carol_peer_3');
    assert.equal(aliceMatched.initiator, false);

    // WebSocket liveness probe (used on network change detection)
    alice.send(JSON.stringify({ type: 'ping' }));
    const pong = await alice.waitFor((m) => m.type === 'pong');
    assert.equal(typeof pong.ts, 'number');

    // Now Carol can relay WebRTC signaling to Alice
    carolInternet.send(JSON.stringify({ type: 'signal', to: 'alice_peer_1', payload: { sdp: 'mock-offer' } }));
    const relayed = await alice.waitFor((m) => m.type === 'signal');
    assert.equal(relayed.from, 'carol_peer_3');
    assert.deepEqual(relayed.payload, { sdp: 'mock-offer' });

    // Server does not relay file bytes over WebSocket
    const toBytes = Buffer.from('alice_peer_1', 'utf8');
    const chunkPayload = Buffer.from('file-bytes-should-not-relay');
    const bdrl = Buffer.concat([Buffer.from('BDRL', 'ascii'), Buffer.from([toBytes.length]), toBytes, chunkPayload]);
    carolInternet.send(bdrl, { binary: true });
    await assert.rejects(() => alice.waitFor((m) => m.type === '__binary__', 200));

    // Unpairing removes both devices from each other's lists
    carolInternet.send(JSON.stringify({ type: 'unpair', peerId: 'alice_peer_1' }));
    const carolUnpaired = await carolInternet.waitFor((m) => m.type === 'unpaired');
    const aliceUnpaired = await alice.waitFor((m) => m.type === 'unpaired');
    assert.equal(carolUnpaired.peerId, 'alice_peer_1');
    assert.equal(aliceUnpaired.peerId, 'carol_peer_3');

    const aliceAfter = await alice.waitFor((m) => m.type === 'peers-update' && m.peers.length === 0);
    assert.equal(aliceAfter.peers.length, 0);
  } finally {
    alice?.close();
    bobSameIp?.close();
    carolInternet?.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('resolveIceServers uses free Google & Cloudflare STUN by default and optional Metered TURN when configured', async () => {
  const freeDefaults = await resolveIceServers({});
  assert.equal(freeDefaults.length, 2);
  assert.equal(freeDefaults[0].urls, 'stun:stun.l.google.com:19302');
  assert.equal(freeDefaults[1].urls, 'stun:stun.cloudflare.com:3478');

  const mockFetch = async () => ({
    ok: true,
    async json() {
      return [
        { urls: 'stun:stun.relay.metered.ca:80' },
        { urls: 'turn:global.relay.metered.ca:443', username: 'u1', credential: 'p1' },
      ];
    },
  });

  const withMetered = await resolveIceServers(
    { METERED_DOMAIN: 'example.metered.live', METERED_API_KEY: 'key123' },
    mockFetch
  );
  assert.equal(withMetered.length, 3);
  assert.equal(withMetered[2].urls, 'turn:global.relay.metered.ca:443');
});

test('SlidingWindowLimiter and WebSocket join-pair-code rate limiting block excessive attempts', async () => {
  const limiter = new SlidingWindowLimiter(2, 1000);
  assert.equal(limiter.allow('ip1', 100), true);
  assert.equal(limiter.allow('ip1', 200), true);
  assert.equal(limiter.allow('ip1', 300), false);
  assert.equal(limiter.allow('ip1', 1200), true);

  const { server } = createApp({ rateLimits: { joinMax: 2, joinWindowMs: 5000 } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let ws;
  try {
    ws = await connectWs(port);
    ws.send(JSON.stringify({ type: 'hello', peerId: 'rate_limit_peer_1', deviceName: 'Tester', deviceType: 'desktop' }));
    await ws.waitFor((m) => m.type === 'welcome');

    ws.send(JSON.stringify({ type: 'join-pair-code', code: 'AAAAAA' }));
    const err1 = await ws.waitFor((m) => m.type === 'pair-error');
    assert.match(err1.message, /Invalid or expired/i);

    ws.send(JSON.stringify({ type: 'join-pair-code', code: 'BBBBBB' }));
    const err2 = await ws.waitFor((m) => m.type === 'pair-error');
    assert.match(err2.message, /Invalid or expired/i);

    ws.send(JSON.stringify({ type: 'join-pair-code', code: 'CCCCCC' }));
    const err3 = await ws.waitFor((m) => m.type === 'pair-error');
    assert.match(err3.message, /Too many pairing attempts/i);
  } finally {
    ws?.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('ensureSelfSignedCert generates and caches TLS cert with localhost and LAN SANs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beamdrop-cert-'));
  try {
    const first = ensureSelfSignedCert({ certDir: tmpDir });
    assert.ok(first.key.includes('PRIVATE KEY'));
    assert.ok(first.cert.includes('CERTIFICATE'));
    assert.ok(first.sanValue.includes('DNS:localhost'));
    assert.ok(first.sanValue.includes('IP:127.0.0.1'));

    const mtime1 = fs.statSync(first.certPath).mtimeMs;
    const second = ensureSelfSignedCert({ certDir: tmpDir });
    const mtime2 = fs.statSync(second.certPath).mtimeMs;
    assert.equal(mtime1, mtime2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Reconnecting with the same peerId swaps sockets atomically without unpairing partners', async () => {
  const { server } = createApp();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let peerA1;
  let peerA2;
  let peerB;

  try {
    peerA1 = await connectWs(port);
    peerA1.send(JSON.stringify({ type: 'hello', peerId: 'swap_peer_alpha', deviceName: 'Alpha', deviceType: 'desktop' }));
    await peerA1.waitFor((m) => m.type === 'welcome');
    const codeMsg = await peerA1.waitFor((m) => m.type === 'pair-code');

    peerB = await connectWs(port);
    peerB.send(JSON.stringify({ type: 'hello', peerId: 'swap_peer_bravo', deviceName: 'Bravo', deviceType: 'mobile' }));
    await peerB.waitFor((m) => m.type === 'welcome');
    await peerB.waitFor((m) => m.type === 'pair-code');

    peerB.send(JSON.stringify({ type: 'join-pair-code', code: codeMsg.code }));
    await peerB.waitFor((m) => m.type === 'pair-matched');
    await peerA1.waitFor((m) => m.type === 'pair-matched');

    // Reconnect peerA with the exact same peerId and WITHOUT knownPairedIds
    peerA2 = await connectWs(port);
    peerA2.send(JSON.stringify({ type: 'hello', peerId: 'swap_peer_alpha', deviceName: 'Alpha2', deviceType: 'desktop' }));
    await peerA2.waitFor((m) => m.type === 'welcome');
    const listA2 = await peerA2.waitFor((m) => m.type === 'peers-update');
    assert.equal(listA2.peers.length, 1);
    assert.equal(listA2.peers[0].peerId, 'swap_peer_bravo');

    // Verify peerB still sees Alpha2 and did NOT receive an unpaired peers-update dropping Alpha
    const listB = await peerB.waitFor((m) => m.type === 'peers-update' && m.peers[0]?.deviceName === 'Alpha2');
    assert.equal(listB.peers.length, 1);
    assert.equal(listB.peers[0].peerId, 'swap_peer_alpha');
  } finally {
    peerA1?.close();
    peerA2?.close();
    peerB?.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
