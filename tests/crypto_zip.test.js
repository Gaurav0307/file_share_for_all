import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import {
  CryptoEngine,
  buildChunkIv,
  hmacSha256,
  randomBytes,
  sha256,
  toBase64,
} from '../public/js/crypto.js';
import { buildZipBlob } from '../public/js/zip.js';
import { extractPairCodeFromQr } from '../public/js/qr.js';
import { extractDirectoryHandle, normalizeSelectedFiles } from '../public/js/transfer.js';

test('Pure-JS sha256 and hmacSha256 match Node native crypto', () => {
  const msg = new TextEncoder().encode('beamdrop-e2ee-test-vector-12345');
  const key = new TextEncoder().encode('super-secret-key');

  const expectedHash = nodeCrypto.createHash('sha256').update(msg).digest('hex');
  const actualHash = Buffer.from(sha256(msg)).toString('hex');
  assert.equal(actualHash, expectedHash);

  const expectedHmac = nodeCrypto.createHmac('sha256', key).update(msg).digest('hex');
  const actualHmac = Buffer.from(hmacSha256(key, msg)).toString('hex');
  assert.equal(actualHmac, expectedHmac);
});

test('CryptoEngine ECDH + AES-256-GCM session and password-protected chunk round-trip', async () => {
  const engineA = new CryptoEngine();
  const engineB = new CryptoEngine();

  const idA = await engineA.createHandshakeIdentity();
  const idB = await engineB.createHandshakeIdentity();

  const sessionA = await engineA.derivePeerSession(idA, idB, 'peerA_123456', 'peerB_123456');
  const sessionB = await engineB.derivePeerSession(idB, idA, 'peerB_123456', 'peerA_123456');

  assert.equal(sessionA.mode, 'aes-256-gcm');
  assert.equal(sessionA.fingerprint, sessionB.fingerprint);

  // Encrypt & decrypt with session key
  const salt = randomBytes(16);
  const iv = buildChunkIv(salt.subarray(0, 4), 0, 7);
  const payload = new TextEncoder().encode('Hello encrypted WebRTC chunk!');
  const cipher = await engineA.encryptBytes(sessionA.sessionKey, sessionA.mode, iv, payload);
  const plain = await engineB.decryptBytes(sessionB.sessionKey, sessionB.mode, iv, cipher);
  assert.deepEqual(plain, payload);

  // Password protection challenge & chunk verification
  const saltB64 = toBase64(salt);
  const pwdKeyA = await engineA.derivePasswordKey('correct-horse-battery', saltB64, 'aes-256-gcm');
  const challenge = await engineA.createAuthChallenge(pwdKeyA, 'aes-256-gcm');

  const pwdKeyBRight = await engineB.derivePasswordKey('correct-horse-battery', saltB64, 'aes-256-gcm');
  const pwdKeyBWrong = await engineB.derivePasswordKey('wrong-password', saltB64, 'aes-256-gcm');

  assert.equal(await engineB.verifyAuthChallenge(pwdKeyBRight, 'aes-256-gcm', challenge), true);
  assert.equal(await engineB.verifyAuthChallenge(pwdKeyBWrong, 'aes-256-gcm', challenge), false);

  const lockedCipher = await engineA.encryptBytes(pwdKeyA, 'aes-256-gcm', iv, payload);
  const unlockedPlain = await engineB.decryptBytes(pwdKeyBRight, 'aes-256-gcm', iv, lockedCipher);
  assert.deepEqual(unlockedPlain, payload);

  await assert.rejects(() => engineB.decryptBytes(pwdKeyBWrong, 'aes-256-gcm', iv, lockedCipher));
});

test('CryptoEngine negotiates dtls-hmac-fallback when one peer lacks WebCrypto subtle', async () => {
  const engineSubtle = new CryptoEngine();
  const engineFallback = new CryptoEngine();
  engineFallback.subtleAvailable = false;

  const idA = await engineSubtle.createHandshakeIdentity();
  const idB = await engineFallback.createHandshakeIdentity();

  const sessionA = await engineSubtle.derivePeerSession(idA, idB, 'peerA_123456', 'peerB_123456');
  const sessionB = await engineFallback.derivePeerSession(idB, idA, 'peerB_123456', 'peerA_123456');

  assert.equal(sessionA.mode, 'dtls-hmac-fallback');
  assert.equal(sessionB.mode, 'dtls-hmac-fallback');
  assert.equal(sessionA.fingerprint, sessionB.fingerprint);

  const saltB64 = toBase64(randomBytes(16));
  const pwdA = await engineSubtle.derivePasswordKey('lan-secret', saltB64, 'dtls-hmac-fallback');
  const pwdB = await engineFallback.derivePasswordKey('lan-secret', saltB64, 'dtls-hmac-fallback');
  const pwdWrong = await engineFallback.derivePasswordKey('nope', saltB64, 'dtls-hmac-fallback');

  const challenge = await engineSubtle.createAuthChallenge(pwdA, 'dtls-hmac-fallback');
  assert.equal(await engineFallback.verifyAuthChallenge(pwdB, 'dtls-hmac-fallback', challenge), true);
  assert.equal(await engineFallback.verifyAuthChallenge(pwdWrong, 'dtls-hmac-fallback', challenge), false);

  const iv = buildChunkIv(randomBytes(4), 1, 2);
  const msg = new TextEncoder().encode('LAN fallback encrypted chunk data');
  const enc = await engineSubtle.encryptBytes(pwdA, 'dtls-hmac-fallback', iv, msg);
  const dec = await engineFallback.decryptBytes(pwdB, 'dtls-hmac-fallback', iv, enc);
  assert.deepEqual(dec, msg);
});

test('buildZipBlob constructs valid ZIP headers and file contents', async () => {
  const zipBlob = await buildZipBlob([
    { path: 'Docs/readme.txt', blob: new Blob(['Hello ZIP world']) },
    { path: 'empty.bin', blob: new Uint8Array(0) },
  ]);

  const bytes = new Uint8Array(await zipBlob.arrayBuffer());
  const view = new DataView(bytes.buffer);

  // Local file header signature 0x04034b50
  assert.equal(view.getUint32(0, true), 0x04034b50);
  // End of central directory signature 0x06054b50 at tail - 22
  assert.equal(view.getUint32(bytes.length - 22, true), 0x06054b50);
  // Total entries = 2
  assert.equal(view.getUint16(bytes.length - 12, true), 2);
  assert.ok(new TextDecoder().decode(bytes).includes('Docs/readme.txt'));
});

test('extractPairCodeFromQr parses pairing URLs and raw codes', () => {
  assert.equal(extractPairCodeFromQr('https://beamdrop.example.com/?pair=a7k9m2'), 'A7K9M2');
  assert.equal(extractPairCodeFromQr('A7K-9M2'), 'A7K9M2');
  assert.equal(extractPairCodeFromQr(''), null);
});

test('extractDirectoryHandle recursively collects nested folder files', async () => {
  const mockRoot = {
    name: 'Photos',
    kind: 'directory',
    async *values() {
      yield {
        kind: 'file',
        name: 'cover.jpg',
        async getFile() {
          return { name: 'cover.jpg', size: 120 };
        },
      };
      yield {
        kind: 'directory',
        name: 'Trip',
        async *values() {
          yield {
            kind: 'file',
            name: 'beach.png',
            async getFile() {
              return { name: 'beach.png', size: 450 };
            },
          };
        },
      };
    },
  };

  const items = await extractDirectoryHandle(mockRoot);
  assert.equal(items.length, 2);
  assert.equal(items[0].relativePath, 'Photos/cover.jpg');
  assert.equal(items[1].relativePath, 'Photos/Trip/beach.png');
});

test('normalizeSelectedFiles preserves relative paths and normalizes separators', () => {
  const out = normalizeSelectedFiles([
    { name: 'a.txt', size: 10, webkitRelativePath: 'Folder\\Sub\\a.txt' },
    { name: 'b.txt', size: 20, webkitRelativePath: '' },
  ]);
  assert.equal(out[0].relativePath, 'Folder/Sub/a.txt');
  assert.equal(out[1].relativePath, 'b.txt');
});
