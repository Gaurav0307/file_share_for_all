// End-to-End Encryption & Password Lock Engine
// Uses Web Crypto API (ECDH P-256 + HKDF-SHA256 + PBKDF2 + AES-256-GCM) in secure contexts,
// and negotiates a compatible pure-JS PBKDF2-SHA256 + HMAC-SHA256 stream cipher fallback
// when either peer is testing over non-HTTPS LAN HTTP.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const AUTH_MAGIC = 'BEAMDROP_AUTH_V1';
const SAFETY_EMOJIS = [
  '🛡️', '🔐', '🦊', '🦉', '🐋', '🦋', '⚡', '🌟',
  '🧭', '🛰️', '💎', '🔥', '🌿', '🌊', '🎯', '🚀',
];

export function hasWebCrypto() {
  return Boolean(globalThis.crypto && globalThis.crypto.subtle);
}

export function randomBytes(length) {
  const buf = new Uint8Array(length);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

export function toBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) {
    binary += String.fromCharCode(...arr.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function fromBase64(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function buildChunkIv(transferSalt4, fileIndex, chunkIndex) {
  const iv = new Uint8Array(12);
  iv.set(transferSalt4.subarray(0, 4), 0);
  const view = new DataView(iv.buffer);
  view.setUint32(4, fileIndex >>> 0, false);
  view.setUint32(8, chunkIndex >>> 0, false);
  return iv;
}

// --- Pure-JS SHA-256 / HMAC-SHA256 / PBKDF2 fallback for non-HTTPS LAN peers ---

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(data) {
  const input = data instanceof Uint8Array ? data : textEncoder.encode(String(data));
  const bitLen = input.length * 8;
  const paddedLen = Math.ceil((input.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((val, idx) => outView.setUint32(idx * 4, val, false));
  return out;
}

export function hmacSha256(keyBytes, messageBytes) {
  let key = keyBytes instanceof Uint8Array ? keyBytes : textEncoder.encode(String(keyBytes));
  if (key.length > 64) {
    key = sha256(key);
  }
  const oKeyPad = new Uint8Array(64);
  const iKeyPad = new Uint8Array(64);
  oKeyPad.fill(0x5c);
  iKeyPad.fill(0x36);
  for (let i = 0; i < key.length; i++) {
    oKeyPad[i] ^= key[i];
    iKeyPad[i] ^= key[i];
  }
  const inner = sha256(concatBytes(iKeyPad, messageBytes));
  return sha256(concatBytes(oKeyPad, inner));
}

function pbkdf2Sha256Fallback(password, salt, iterations = 10_000) {
  const passBytes = textEncoder.encode(password);
  const blockInput = new Uint8Array(salt.length + 4);
  blockInput.set(salt, 0);
  blockInput[salt.length + 3] = 1;

  let u = hmacSha256(passBytes, blockInput);
  const t = new Uint8Array(u);
  for (let i = 1; i < iterations; i++) {
    u = hmacSha256(passBytes, u);
    for (let j = 0; j < 32; j++) {
      t[j] ^= u[j];
    }
  }
  return t;
}

function hmacStreamTransform(key32, iv12, data) {
  const out = new Uint8Array(data.length);
  const blockInput = new Uint8Array(16);
  blockInput.set(iv12, 0);
  const view = new DataView(blockInput.buffer);

  for (let offset = 0, counter = 0; offset < data.length; offset += 32, counter++) {
    view.setUint32(12, counter >>> 0, false);
    const keystream = hmacSha256(key32, blockInput);
    const end = Math.min(32, data.length - offset);
    for (let i = 0; i < end; i++) {
      out[offset + i] = data[offset + i] ^ keystream[i];
    }
  }
  return out;
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function sha256Hex(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let digest;
  if (hasWebCrypto()) {
    digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', input));
  } else {
    digest = sha256(input);
  }
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function formatSafetyFingerprint(hashBytes) {
  const emojis = [
    SAFETY_EMOJIS[hashBytes[0] % SAFETY_EMOJIS.length],
    SAFETY_EMOJIS[hashBytes[1] % SAFETY_EMOJIS.length],
    SAFETY_EMOJIS[hashBytes[2] % SAFETY_EMOJIS.length],
    SAFETY_EMOJIS[hashBytes[3] % SAFETY_EMOJIS.length],
  ].join(' ');
  const hex = Array.from(hashBytes.subarray(4, 7))
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
  return `${emojis} · ${hex}`;
}

/**
 * Manages per-peer E2EE session keys and optional password-locked transfer keys.
 */
export class CryptoEngine {
  constructor() {
    this.subtleAvailable = hasWebCrypto();
  }

  async createHandshakeIdentity() {
    if (!this.subtleAvailable) {
      const nonce = randomBytes(32);
      return {
        hasSubtle: false,
        publicKeyB64: toBase64(nonce),
        privateKey: nonce,
      };
    }

    const keyPair = await globalThis.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits']
    );
    const rawPub = await globalThis.crypto.subtle.exportKey('raw', keyPair.publicKey);
    return {
      hasSubtle: true,
      publicKeyB64: toBase64(new Uint8Array(rawPub)),
      privateKey: keyPair.privateKey,
      publicKey: keyPair.publicKey,
    };
  }

  async derivePeerSession(localIdentity, remoteHandshake, localPeerId, remotePeerId) {
    const orderedIds = [localPeerId, remotePeerId].sort().join('|');
    const infoBytes = textEncoder.encode(`beamdrop-e2ee-v1:${orderedIds}`);

    if (this.subtleAvailable && localIdentity.hasSubtle && remoteHandshake.hasSubtle) {
      const remotePubBytes = fromBase64(remoteHandshake.publicKeyB64);
      const remotePubKey = await globalThis.crypto.subtle.importKey(
        'raw',
        remotePubBytes,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );

      const sharedBits = await globalThis.crypto.subtle.deriveBits(
        { name: 'ECDH', public: remotePubKey },
        localIdentity.privateKey,
        256
      );

      const hkdfKey = await globalThis.crypto.subtle.importKey(
        'raw',
        sharedBits,
        'HKDF',
        false,
        ['deriveKey', 'deriveBits']
      );

      const sessionKey = await globalThis.crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: textEncoder.encode('beamdrop-session-salt'),
          info: infoBytes,
        },
        hkdfKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );

      const fingerprintBits = await globalThis.crypto.subtle.deriveBits(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: textEncoder.encode('beamdrop-fingerprint-salt'),
          info: infoBytes,
        },
        hkdfKey,
        64
      );

      return {
        mode: 'aes-256-gcm',
        label: 'E2EE · AES-256-GCM',
        sessionKey,
        fingerprint: formatSafetyFingerprint(new Uint8Array(fingerprintBits)),
      };
    }

    // Fallback mode when at least one peer is on non-HTTPS LAN HTTP
    const keys = [localIdentity.publicKeyB64, remoteHandshake.publicKeyB64].sort().join(':');
    const digest = sha256(concatBytes(textEncoder.encode(keys), infoBytes));
    return {
      mode: 'dtls-hmac-fallback',
      label: 'DTLS + App Auth (LAN HTTP)',
      sessionKey: digest,
      fingerprint: formatSafetyFingerprint(digest),
    };
  }

  async derivePasswordKey(password, saltB64, mode) {
    const salt = fromBase64(saltB64);
    if (mode === 'aes-256-gcm' && this.subtleAvailable) {
      const baseKey = await globalThis.crypto.subtle.importKey(
        'raw',
        textEncoder.encode(password),
        'PBKDF2',
        false,
        ['deriveKey']
      );
      return globalThis.crypto.subtle.deriveKey(
        {
          name: 'PBKDF2',
          salt,
          iterations: 100_000,
          hash: 'SHA-256',
        },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
    }

    return pbkdf2Sha256Fallback(password, salt, 10_000);
  }

  async createAuthChallenge(passwordKey, mode) {
    const iv = randomBytes(12);
    const plain = textEncoder.encode(AUTH_MAGIC);
    const encrypted = await this.encryptBytes(passwordKey, mode, iv, plain);
    return toBase64(concatBytes(iv, encrypted));
  }

  async verifyAuthChallenge(passwordKey, mode, challengeB64) {
    try {
      const raw = fromBase64(challengeB64);
      if (raw.length < 13) return false;
      const iv = raw.subarray(0, 12);
      const cipher = raw.subarray(12);
      const plain = await this.decryptBytes(passwordKey, mode, iv, cipher);
      return textDecoder.decode(plain) === AUTH_MAGIC;
    } catch {
      return false;
    }
  }

  async encryptBytes(key, mode, iv12, plainBytes) {
    const input = plainBytes instanceof Uint8Array ? plainBytes : new Uint8Array(plainBytes);
    if (mode === 'aes-256-gcm' && this.subtleAvailable) {
      const cipherBuf = await globalThis.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv12 },
        key,
        input
      );
      return new Uint8Array(cipherBuf);
    }

    const cipher = hmacStreamTransform(key, iv12, input);
    const tag = hmacSha256(key, concatBytes(iv12, cipher)).subarray(0, 16);
    return concatBytes(cipher, tag);
  }

  async decryptBytes(key, mode, iv12, cipherBytes) {
    const input = cipherBytes instanceof Uint8Array ? cipherBytes : new Uint8Array(cipherBytes);
    if (mode === 'aes-256-gcm' && this.subtleAvailable) {
      const plainBuf = await globalThis.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv12 },
        key,
        input
      );
      return new Uint8Array(plainBuf);
    }

    if (input.length < 16) {
      throw new Error('Ciphertext too short');
    }
    const cipher = input.subarray(0, input.length - 16);
    const tag = input.subarray(input.length - 16);
    const expectedTag = hmacSha256(key, concatBytes(iv12, cipher)).subarray(0, 16);
    if (!constantTimeEqual(tag, expectedTag)) {
      throw new Error('Authentication tag mismatch');
    }
    return hmacStreamTransform(key, iv12, cipher);
  }
}
