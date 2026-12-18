// P2P File & Folder Transfer Engine
// Supports multi-file & nested folder sharing, 64KB chunked streaming with backpressure,
// AES-256-GCM / PBKDF2 optional password lock, live speed/ETA, pause/resume, and crash/disconnect resume.

import { buildChunkIv, fromBase64, randomBytes, sha256Hex, toBase64 } from './crypto.js';
import { buildZipBlob } from './zip.js';

const MIME_BY_EXT = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  aac: 'audio/aac',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  sh: 'text/plain; charset=utf-8',
  env: 'text/plain; charset=utf-8',
  yaml: 'text/plain; charset=utf-8',
  yml: 'text/plain; charset=utf-8',
  json: 'application/json',
  csv: 'text/csv',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  zip: 'application/zip',
};

export function inferMimeType(fileName, declaredMime = '') {
  const cleanDeclared = typeof declaredMime === 'string' ? declaredMime.trim() : '';
  if (cleanDeclared && cleanDeclared !== 'application/octet-stream') {
    return cleanDeclared;
  }
  const name = String(fileName || '').toLowerCase();
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx !== -1 && dotIdx < name.length - 1) {
    const ext = name.slice(dotIdx + 1);
    if (MIME_BY_EXT[ext]) {
      return MIME_BY_EXT[ext];
    }
  }
  return cleanDeclared || 'application/octet-stream';
}

function ensureBlobMime(blob, fileEntry) {
  if (!blob) return blob;
  const mime = inferMimeType(fileEntry?.name, fileEntry?.mime);
  if (mime && mime !== 'application/octet-stream' && blob.type !== mime) {
    return blob.slice(0, blob.size, mime);
  }
  if (!blob.type) {
    return blob.slice(0, blob.size, mime || 'application/octet-stream');
  }
  return blob;
}

function triggerAnchorDownload(url, filename) {
  if (typeof document === 'undefined' || !url) return;
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 1000);
}

export const CHUNK_SIZE = 64 * 1024; // Default fallback; negotiated up to 192 KB per session
const READ_AHEAD_CHUNKS = 8; // Read & encrypt 8 chunks (~1.5 MB) in parallel
const HEADER_BYTES = 32;
const TAIL_VERIFY_BYTES = 64 * 1024;
export const MAX_CLIPBOARD_CHARS = 128 * 1024;

function hexToBytes16(hex) {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function bytes16ToHex(bytes) {
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function createTransferId() {
  return bytes16ToHex(randomBytes(16));
}

function packChunkFrame(transferId, fileIndex, chunkIndex, offset, encryptedBytes) {
  const frame = new Uint8Array(HEADER_BYTES + encryptedBytes.length);
  frame.set(hexToBytes16(transferId), 0);
  const view = new DataView(frame.buffer);
  view.setUint32(16, fileIndex >>> 0, false);
  view.setUint32(20, chunkIndex >>> 0, false);
  view.setBigUint64(24, BigInt(offset), false);
  frame.set(encryptedBytes, HEADER_BYTES);
  return frame;
}

function unpackChunkFrame(frameBytes) {
  if (frameBytes.length <= HEADER_BYTES) {
    throw new Error('Malformed chunk frame');
  }
  const transferId = bytes16ToHex(frameBytes.subarray(0, 16));
  const view = new DataView(frameBytes.buffer, frameBytes.byteOffset, HEADER_BYTES);
  const fileIndex = view.getUint32(16, false);
  const chunkIndex = view.getUint32(20, false);
  const offset = Number(view.getBigUint64(24, false));
  const payload = frameBytes.subarray(HEADER_BYTES);
  return { transferId, fileIndex, chunkIndex, offset, payload };
}

/**
 * Recursively collect files with preserved relative paths from drag-and-drop DataTransfer.
 */
export async function extractDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (entries.length === 0) {
    return Array.from(dataTransfer?.files || []).map((file) => ({
      file,
      relativePath: (file.webkitRelativePath || file.name).replace(/\\/g, '/'),
    }));
  }

  const collected = [];

  async function walkEntry(entry, prefix = '') {
    try {
      if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        const rel = prefix ? `${prefix}/${file.name}` : file.name;
        collected.push({ file, relativePath: rel });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        while (true) {
          const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
          if (!batch || batch.length === 0) break;
          for (const child of batch) {
            await walkEntry(child, nextPrefix);
          }
        }
      }
    } catch {
      // Skip unreadable entries without aborting the rest of the folder
    }
  }

  for (const entry of entries) {
    await walkEntry(entry, '');
  }
  return collected;
}

/**
 * Recursively collect files from a FileSystemDirectoryHandle (showDirectoryPicker).
 */
export async function extractDirectoryHandle(dirHandle, prefix = dirHandle?.name || '') {
  const collected = [];
  if (!dirHandle) return collected;

  async function walk(handle, currentPrefix) {
    for await (const entry of handle.values()) {
      const rel = currentPrefix ? `${currentPrefix}/${entry.name}` : entry.name;
      if (entry.kind === 'file') {
        try {
          const file = await entry.getFile();
          collected.push({ file, relativePath: rel, fileHandle: entry });
        } catch {
          // Skip unreadable files
        }
      } else if (entry.kind === 'directory') {
        await walk(entry, rel);
      }
    }
  }

  await walk(dirHandle, prefix);
  return collected;
}

/**
 * Collect files and FileSystemFileHandles from showOpenFilePicker().
 */
export async function extractFileHandles(fileHandles) {
  const collected = [];
  for (const handle of fileHandles || []) {
    try {
      const file = await handle.getFile();
      collected.push({ file, relativePath: file.name, fileHandle: handle });
    } catch {
      // Skip unreadable handle
    }
  }
  return collected;
}

export function normalizeSelectedFiles(fileList) {
  return Array.from(fileList || []).map((file) => ({
    file,
    relativePath: (file.webkitRelativePath || file.name).replace(/\\/g, '/'),
  }));
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / 1024 ** exp;
  return `${val >= 100 || exp === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[exp]}`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  if (seconds < 1) return '<1s';
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export class TransferManager {
  constructor({
    cryptoEngine,
    storage,
    getPeerSession,
    onTransfersChanged,
    onIncomingOffer,
    onClipboardReceived,
    onToast,
  }) {
    this.crypto = cryptoEngine;
    this.storage = storage;
    this.getPeerSession = getPeerSession;
    this.onTransfersChanged = onTransfersChanged;
    this.onIncomingOffer = onIncomingOffer;
    this.onClipboardReceived = onClipboardReceived;
    this.onToast = onToast;

    /** @type {Map<string, object>} */
    this.transfers = new Map();
    /** @type {Map<string, Promise<void>>} */
    this.writeQueues = new Map();
    /** @type {Map<string, Array<object>>} */
    this.incomingBatches = new Map();
    /** @type {Map<string, { files: Map<number, object>, zip: object | null }>} */
    this.preparedDownloads = new Map();
    /** @type {Map<string, Function>} */
    this.pendingResetAcks = new Map();
  }

  async init() {
    const saved = await this.storage.listResumableTransfers();
    for (const rec of saved) {
      if (rec.direction === 'receive') {
        rec.status = 'interrupted';
        rec.speedBps = 0;
        rec.etaSeconds = null;
        this.transfers.set(rec.transferId, rec);
      } else if (rec.direction === 'send' && rec.hasSenderHandles) {
        rec.status = 'interrupted';
        rec.speedBps = 0;
        rec.etaSeconds = null;
        this.transfers.set(rec.transferId, rec);
      }
    }
    this.onTransfersChanged?.(this.getTransferList());
  }

  getTransferList() {
    return Array.from(this.transfers.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  _updateSpeed(tx, deltaBytes) {
    const now = performance.now();
    if (!tx._lastSampleAt) {
      tx._lastSampleAt = now;
      tx._windowBytes = deltaBytes;
      return;
    }
    tx._windowBytes = (tx._windowBytes || 0) + deltaBytes;
    const elapsed = (now - tx._lastSampleAt) / 1000;
    if (elapsed >= 0.35) {
      const instantBps = tx._windowBytes / elapsed;
      tx.speedBps = tx.speedBps ? tx.speedBps * 0.65 + instantBps * 0.35 : instantBps;
      const remaining = Math.max(0, tx.totalBytes - tx.transferredBytes);
      tx.etaSeconds = tx.speedBps > 0 ? remaining / tx.speedBps : null;
      tx._lastSampleAt = now;
      tx._windowBytes = 0;
    }
  }

  async startOutgoingTransfer({ peerId, peerName, stagedFiles, password = '' }) {
    const session = this.getPeerSession(peerId);
    if (!session || !session.isReady()) {
      throw new Error('Peer connection is not ready yet.');
    }
    if (!stagedFiles || stagedFiles.length === 0) {
      throw new Error('Select at least one file or folder.');
    }

    const transferId = createTransferId();
    const chunkSize = session.getOptimalChunkSize?.() || CHUNK_SIZE;
    const saltBytes = randomBytes(16);
    const saltB64 = toBase64(saltBytes);
    const hasPassword = Boolean(password && password.length > 0);
    const mode = session.e2eeSession.mode;

    let transferKey = session.e2eeSession.sessionKey;
    let authChallenge = null;
    if (hasPassword) {
      transferKey = await this.crypto.derivePasswordKey(password, saltB64, mode);
      authChallenge = await this.crypto.createAuthChallenge(transferKey, mode);
    }

    const files = stagedFiles.map((item, index) => ({
      index,
      name: item.file.name,
      relativePath: item.relativePath || item.file.name,
      size: item.file.size,
      mime: item.file.type || 'application/octet-stream',
      file: item.file,
      fileHandle: item.fileHandle || null,
      sentBytes: 0,
      completed: false,
    }));

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const hasSenderHandles = files.some((f) => Boolean(f.fileHandle));
    const tx = {
      transferId,
      direction: 'send',
      peerId,
      peerName,
      files,
      totalBytes,
      transferredBytes: 0,
      chunkSize,
      saltB64,
      salt4: saltBytes.subarray(0, 4),
      hasPassword,
      hasSenderHandles,
      mode,
      transferKey,
      status: 'waiting_accept',
      speedBps: 0,
      etaSeconds: null,
      createdAt: Date.now(),
      paused: false,
      cancelled: false,
    };

    this.transfers.set(transferId, tx);
    if (hasSenderHandles) {
      await this.storage.saveSenderHandles?.(transferId, files);
      await this._persistSendState(tx);
    }
    this.onTransfersChanged?.(this.getTransferList());

    await session.sendControl({
      type: 'transfer-offer',
      transferId,
      chunkSize,
      saltB64,
      hasPassword,
      authChallenge,
      totalBytes,
      files: files.map((f) => ({
        index: f.index,
        name: f.name,
        relativePath: f.relativePath,
        size: f.size,
        mime: f.mime,
      })),
    });

    return tx;
  }

  async sendClipboard({ peerId, text }) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('Enter or paste text to share.');
    }
    if (text.length > MAX_CLIPBOARD_CHARS) {
      throw new Error(`Clipboard text exceeds ${MAX_CLIPBOARD_CHARS} character limit.`);
    }
    const session = this.getPeerSession(peerId);
    if (!session || !session.isReady()) {
      throw new Error('Peer connection is not ready yet.');
    }

    const item = {
      id: createTransferId(),
      direction: 'send',
      peerId,
      peerName: session.remotePeer.deviceName,
      text,
      timestamp: Date.now(),
    };

    await session.sendControl({
      type: 'clipboard-share',
      id: item.id,
      text,
      sentAt: item.timestamp,
    });

    return item;
  }

  async handleControlMessage(session, msg) {
    switch (msg.type) {
      case 'transfer-offer':
        await this._onTransferOffer(session, msg);
        break;
      case 'transfer-accept':
        await this._onTransferAccept(session, msg);
        break;
      case 'transfer-decline':
        this._onTransferDecline(msg);
        break;
      case 'transfer-pause':
        this._onRemotePause(msg.transferId, true);
        break;
      case 'transfer-resume':
        this._onRemotePause(msg.transferId, false);
        break;
      case 'transfer-cancel':
        await this._onRemoteCancel(msg.transferId);
        break;
      case 'file-complete':
        await this._onRemoteFileComplete(msg);
        break;
      case 'transfer-complete':
        await this._onRemoteTransferComplete(msg.transferId);
        break;
      case 'transfer-ack':
        this._onTransferAck(msg);
        break;
      case 'transfer-complete-ack':
        this._onTransferCompleteAck(msg.transferId);
        break;
      case 'transfer-resume-probe':
        await this._onResumeProbe(session, msg);
        break;
      case 'transfer-resume-ready':
        await this._onResumeReady(session, msg);
        break;
      case 'transfer-reset-offsets':
        await this._onResetOffsets(session, msg);
        break;
      case 'transfer-reset-ack': {
        const resolve = this.pendingResetAcks.get(msg.transferId);
        if (resolve) {
          this.pendingResetAcks.delete(msg.transferId);
          resolve();
        }
        break;
      }
      case 'clipboard-share':
        if (typeof msg.text === 'string' && msg.text.length > 0 && msg.text.length <= MAX_CLIPBOARD_CHARS) {
          this.onClipboardReceived?.({
            id: typeof msg.id === 'string' ? msg.id : createTransferId(),
            direction: 'receive',
            peerId: session.remotePeer.peerId,
            peerName: session.remotePeer.deviceName,
            text: msg.text,
            timestamp: Date.now(),
          });
        }
        break;
      default:
        break;
    }
  }

  async _onTransferOffer(session, msg) {
    const saltBytes = fromBase64(msg.saltB64);
    const chunkSize = Number(msg.chunkSize) > 0 ? Number(msg.chunkSize) : CHUNK_SIZE;
    const files = msg.files.map((f) => ({
      ...f,
      receivedBytes: 0,
      uniqueBytesReceived: 0,
      contiguousChunkIndex: 0,
      receivedChunks: new Set(),
      completed: false,
      remoteMarkedComplete: false,
    }));

    const tx = {
      transferId: msg.transferId,
      direction: 'receive',
      peerId: session.remotePeer.peerId,
      peerName: session.remotePeer.deviceName,
      files,
      totalBytes: msg.totalBytes,
      transferredBytes: 0,
      chunkSize,
      saltB64: msg.saltB64,
      salt4: saltBytes.subarray(0, 4),
      hasPassword: Boolean(msg.hasPassword),
      authChallenge: msg.authChallenge || null,
      mode: session.e2eeSession.mode,
      transferKey: session.e2eeSession.sessionKey,
      targetDirHandle: null,
      status: 'pending_confirm',
      speedBps: 0,
      etaSeconds: null,
      createdAt: Date.now(),
      paused: false,
      cancelled: false,
      remoteMarkedComplete: false,
    };

    this.transfers.set(tx.transferId, tx);
    this.onTransfersChanged?.(this.getTransferList());

    this.onIncomingOffer?.({
      transfer: tx,
      session,
      verifyPassword: async (password) => {
        const candidateKey = await this.crypto.derivePasswordKey(password, tx.saltB64, tx.mode);
        const ok = await this.crypto.verifyAuthChallenge(candidateKey, tx.mode, tx.authChallenge);
        if (ok) {
          tx.transferKey = candidateKey;
        }
        return ok;
      },
      accept: async ({ targetDirHandle = null } = {}) => {
        tx.targetDirHandle = targetDirHandle;
        tx.status = 'in_progress';
        await this._persistReceiveState(tx);
        this.onTransfersChanged?.(this.getTransferList());

        const resumeOffsets = tx.files.map((f) => ({
          index: f.index,
          receivedBytes: f.receivedBytes || 0,
          tailHash: '',
        }));
        await session.sendControl({
          type: 'transfer-accept',
          transferId: tx.transferId,
          resumeOffsets,
        });
      },
      decline: async () => {
        tx.status = 'declined';
        this.transfers.delete(tx.transferId);
        this.onTransfersChanged?.(this.getTransferList());
        await session.sendControl({
          type: 'transfer-decline',
          transferId: tx.transferId,
        });
      },
    });
  }

  _onTransferDecline(msg) {
    const tx = this.transfers.get(msg.transferId);
    if (!tx) return;
    tx.status = 'declined';
    tx.speedBps = 0;
    tx.etaSeconds = null;
    this.onTransfersChanged?.(this.getTransferList());
    this.onToast?.(`${tx.peerName} declined the transfer.`, 'warning');
  }

  async _onTransferAccept(session, msg) {
    const tx = this.transfers.get(msg.transferId);
    if (!tx || tx.direction !== 'send') return;

    if (Array.isArray(msg.resumeOffsets)) {
      const resetIndices = [];
      for (const item of msg.resumeOffsets) {
        const fileEntry = tx.files[item.index];
        if (!fileEntry) continue;
        if (item.receivedBytes > 0 && item.receivedBytes <= fileEntry.size) {
          const tailLen = Math.min(TAIL_VERIFY_BYTES, item.receivedBytes);
          const tailSlice = new Uint8Array(
            await fileEntry.file.slice(item.receivedBytes - tailLen, item.receivedBytes).arrayBuffer()
          );
          const localTailHash = await sha256Hex(tailSlice);
          if (item.tailHash && item.tailHash === localTailHash) {
            fileEntry.sentBytes = item.receivedBytes;
            fileEntry.completed = item.receivedBytes === fileEntry.size;
          } else {
            fileEntry.sentBytes = 0;
            fileEntry.completed = fileEntry.size === 0;
            resetIndices.push(fileEntry.index);
          }
        }
      }
      tx.transferredBytes = tx.files.reduce((sum, f) => sum + f.sentBytes, 0);

      if (resetIndices.length > 0 && session?.isReady?.()) {
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            this.pendingResetAcks.delete(tx.transferId);
            resolve();
          }, 1500);
          this.pendingResetAcks.set(tx.transferId, () => {
            clearTimeout(timer);
            resolve();
          });
          session
            .sendControl({
              type: 'transfer-reset-offsets',
              transferId: tx.transferId,
              fileIndices: resetIndices,
            })
            .catch(() => {
              clearTimeout(timer);
              this.pendingResetAcks.delete(tx.transferId);
              resolve();
            });
        });
      }
    }

    tx.status = 'in_progress';
    tx.paused = false;
    this.onTransfersChanged?.(this.getTransferList());
    this._runSendLoop(session, tx);
  }

  async _runSendLoop(session, tx) {
    if (tx._sending) return;
    tx._sending = true;
    const chunkSize = tx.chunkSize || CHUNK_SIZE;
    const blockBytes = chunkSize * READ_AHEAD_CHUNKS;

    try {
      for (const fileEntry of tx.files) {
        if (tx.cancelled) break;
        if (fileEntry.completed) continue;

        let offset = fileEntry.sentBytes || 0;
        let chunkIndex = Math.floor(offset / chunkSize);

        while (offset < fileEntry.size) {
          if (tx.cancelled) break;
          while (tx.paused && !tx.cancelled) {
            await new Promise((r) => setTimeout(r, 100));
          }
          if (tx.cancelled) break;

          if (!session.isReady()) {
            tx.status = 'interrupted';
            tx.speedBps = 0;
            tx.etaSeconds = null;
            this.onTransfersChanged?.(this.getTransferList());
            return;
          }

          // Read a large super-block in one disk call and encrypt chunks in parallel
          const blockEnd = Math.min(fileEntry.size, offset + blockBytes);
          const blockBuf = new Uint8Array(await fileEntry.file.slice(offset, blockEnd).arrayBuffer());

          const chunkJobs = [];
          for (let relPos = 0; relPos < blockBuf.length; relPos += chunkSize) {
            const sliceEnd = Math.min(blockBuf.length, relPos + chunkSize);
            const plainChunk = blockBuf.subarray(relPos, sliceEnd);
            const absOffset = offset + relPos;
            const cIdx = chunkIndex++;
            chunkJobs.push(
              (async () => {
                const iv = buildChunkIv(tx.salt4, fileEntry.index, cIdx);
                const encrypted = await this.crypto.encryptBytes(tx.transferKey, tx.mode, iv, plainChunk);
                return {
                  frame: packChunkFrame(tx.transferId, fileEntry.index, cIdx, absOffset, encrypted),
                  bytesLen: plainChunk.length,
                  endOffset: absOffset + plainChunk.length,
                };
              })()
            );
          }

          const prepared = await Promise.all(chunkJobs);
          for (const item of prepared) {
            if (tx.cancelled) break;
            while (tx.paused && !tx.cancelled) {
              await new Promise((r) => setTimeout(r, 100));
            }
            if (tx.cancelled) break;
            await session.sendBinary(item.frame);
            fileEntry.sentBytes = item.endOffset;
          }

          offset = blockEnd;
        }

        if (!tx.cancelled && offset >= fileEntry.size) {
          fileEntry.completed = true;
          await session.sendControl({
            type: 'file-complete',
            transferId: tx.transferId,
            fileIndex: fileEntry.index,
          });
        }
      }

      if (!tx.cancelled && tx.files.every((f) => f.completed)) {
        await session.sendControl({
          type: 'transfer-complete',
          transferId: tx.transferId,
        });
        this.onTransfersChanged?.(this.getTransferList());
      }
    } catch (err) {
      console.warn('Transfer send interrupted:', err);
      if (!tx.cancelled) {
        tx.status = 'interrupted';
        tx.speedBps = 0;
        tx.etaSeconds = null;
        this.onTransfersChanged?.(this.getTransferList());
      }
    } finally {
      tx._sending = false;
    }
  }

  handleBinaryChunk(_session, frameBytes) {
    let parsed;
    try {
      parsed = unpackChunkFrame(frameBytes);
    } catch {
      return;
    }

    const tx = this.transfers.get(parsed.transferId);
    if (!tx || tx.direction !== 'receive' || tx.cancelled) return;

    let queue = this.incomingBatches.get(tx.transferId);
    if (!queue) {
      queue = [];
      this.incomingBatches.set(tx.transferId, queue);
    }
    queue.push(parsed);
    this._scheduleDrain(tx);
  }

  _scheduleDrain(tx) {
    if (tx._draining || tx.cancelled) return;
    tx._draining = true;

    const prev = this.writeQueues.get(tx.transferId) || Promise.resolve();
    const next = prev
      .then(() => this._drainIncomingBatches(tx))
      .catch((err) => {
        console.error('Chunk decrypt/write error:', err);
        tx.status = 'error';
        tx.errorMessage = err.message || 'Decryption failed';
        this.onTransfersChanged?.(this.getTransferList());
      })
      .finally(() => {
        tx._draining = false;
        const remaining = this.incomingBatches.get(tx.transferId);
        if (remaining && remaining.length > 0 && !tx.cancelled) {
          this._scheduleDrain(tx);
        }
      });
    this.writeQueues.set(tx.transferId, next);
  }

  async _drainIncomingBatches(tx) {
    const queue = this.incomingBatches.get(tx.transferId);
    if (!queue) return;

    const chunkSize = tx.chunkSize || CHUNK_SIZE;

    while (queue.length > 0 && !tx.cancelled) {
      // Take up to 16 queued chunks and decrypt concurrently
      const batch = queue.splice(0, 16);
      const decrypted = await Promise.all(
        batch.map(async (item) => {
          const iv = buildChunkIv(tx.salt4, item.fileIndex, item.chunkIndex);
          const plain = await this.crypto.decryptBytes(tx.transferKey, tx.mode, iv, item.payload);
          return { ...item, plain };
        })
      );

      // Group decrypted chunks by fileIndex for single-transaction / coalesced writes
      const byFile = new Map();
      for (const item of decrypted) {
        if (!tx.files[item.fileIndex]) continue;
        let list = byFile.get(item.fileIndex);
        if (!list) {
          list = [];
          byFile.set(item.fileIndex, list);
        }
        list.push({ offset: item.offset, data: item.plain, chunkIndex: item.chunkIndex });
      }

      let totalBatchBytes = 0;
      for (const [fileIndex, items] of byFile.entries()) {
        const fileEntry = tx.files[fileIndex];
        await this.storage.writeBatch(
          tx.transferId,
          fileIndex,
          items,
          tx.targetDirHandle,
          fileEntry.relativePath
        );

        if (!fileEntry.receivedChunks) {
          fileEntry.receivedChunks = new Set();
          fileEntry.contiguousChunkIndex = Math.floor((fileEntry.receivedBytes || 0) / chunkSize);
        }

        for (const item of items) {
          if (item.chunkIndex >= fileEntry.contiguousChunkIndex && !fileEntry.receivedChunks.has(item.chunkIndex)) {
            fileEntry.receivedChunks.add(item.chunkIndex);
            fileEntry.uniqueBytesReceived = (fileEntry.uniqueBytesReceived || 0) + item.data.length;
            totalBatchBytes += item.data.length;
          }
        }

        while (fileEntry.receivedChunks.has(fileEntry.contiguousChunkIndex)) {
          fileEntry.receivedChunks.delete(fileEntry.contiguousChunkIndex);
          fileEntry.contiguousChunkIndex++;
        }

        fileEntry.receivedBytes = Math.min(fileEntry.size, fileEntry.contiguousChunkIndex * chunkSize);
        if (fileEntry.remoteMarkedComplete && fileEntry.receivedBytes >= fileEntry.size) {
          await this.storage.closeFileSink(tx.transferId, fileIndex);
          fileEntry.completed = true;
        }
      }

      if (totalBatchBytes > 0) {
        tx.transferredBytes = Math.min(tx.totalBytes, tx.transferredBytes + totalBatchBytes);
        this._updateSpeed(tx, totalBatchBytes);
      }

      tx._batchesSincePersist = (tx._batchesSincePersist || 0) + 1;
      if (tx._batchesSincePersist >= 8) {
        tx._batchesSincePersist = 0;
        await this._persistReceiveState(tx);
      }

      const now = Date.now();
      if (!tx._lastAckSentAt || now - tx._lastAckSentAt >= 250) {
        tx._lastAckSentAt = now;
        const session = this.getPeerSession(tx.peerId);
        if (session?.isReady()) {
          session
            .sendControl({
              type: 'transfer-ack',
              transferId: tx.transferId,
              receivedBytes: tx.transferredBytes,
              speedBps: tx.speedBps,
              etaSeconds: tx.etaSeconds,
            })
            .catch(() => {});
        }
      }

      this.onTransfersChanged?.(this.getTransferList());
    }

    await this._maybeFinalizeTransfer(tx);
  }

  async _onRemoteFileComplete(msg) {
    const tx = this.transfers.get(msg.transferId);
    if (!tx || tx.direction !== 'receive') return;

    const pending = this.writeQueues.get(tx.transferId) || Promise.resolve();
    await pending;

    const fileEntry = tx.files[msg.fileIndex];
    if (!fileEntry) return;

    fileEntry.remoteMarkedComplete = true;
    if (fileEntry.size === 0) {
      await this.storage.openFileSink(
        tx.transferId,
        msg.fileIndex,
        fileEntry.relativePath,
        tx.targetDirHandle
      );
      await this.storage.closeFileSink(tx.transferId, msg.fileIndex);
      fileEntry.completed = true;
    } else if (fileEntry.receivedBytes >= fileEntry.size) {
      await this.storage.closeFileSink(tx.transferId, msg.fileIndex);
      fileEntry.completed = true;
    }

    await this._persistReceiveState(tx);
    await this._maybeFinalizeTransfer(tx);
    this.onTransfersChanged?.(this.getTransferList());
  }

  async _onRemoteTransferComplete(transferId) {
    const tx = this.transfers.get(transferId);
    if (!tx || tx.direction !== 'receive') return;

    const pending = this.writeQueues.get(tx.transferId) || Promise.resolve();
    await pending;

    tx.remoteMarkedComplete = true;
    await this._maybeFinalizeTransfer(tx);
  }

  async _maybeFinalizeTransfer(tx) {
    if (!tx || tx.direction !== 'receive' || tx.status === 'completed' || tx.cancelled) return;
    if (!tx.remoteMarkedComplete) return;
    if (!tx.files.every((f) => f.completed || f.receivedBytes >= f.size)) return;

    for (const f of tx.files) {
      f.completed = true;
    }
    await this.storage.closeTransferWritables(tx.transferId);
    tx.status = 'completed';
    tx.speedBps = 0;
    tx.etaSeconds = 0;
    await this._persistReceiveState(tx);
    const session = this.getPeerSession(tx.peerId);
    if (session?.isReady()) {
      await session
        .sendControl({
          type: 'transfer-complete-ack',
          transferId: tx.transferId,
        })
        .catch(() => {});
    }
    this.onTransfersChanged?.(this.getTransferList());
    this.onToast?.(`Received ${tx.files.length} item(s) from ${tx.peerName}!`, 'success');
  }

  _onTransferAck(msg) {
    const tx = this.transfers.get(msg.transferId);
    if (!tx || tx.direction !== 'send' || tx.status === 'completed' || tx.cancelled) return;
    if (typeof msg.receivedBytes === 'number' && msg.receivedBytes >= tx.transferredBytes) {
      tx.transferredBytes = Math.min(tx.totalBytes, msg.receivedBytes);
    }
    if (typeof msg.speedBps === 'number') {
      tx.speedBps = msg.speedBps;
    }
    if (msg.etaSeconds !== undefined) {
      tx.etaSeconds = msg.etaSeconds;
    }
    this.onTransfersChanged?.(this.getTransferList());
  }

  _onTransferCompleteAck(transferId) {
    const tx = this.transfers.get(transferId);
    if (!tx || tx.direction !== 'send' || tx.status === 'completed' || tx.cancelled) return;
    tx.transferredBytes = tx.totalBytes;
    tx.status = 'completed';
    tx.speedBps = 0;
    tx.etaSeconds = 0;
    if (tx.hasSenderHandles) {
      this.storage.deleteTransferData(transferId).catch(() => {});
    }
    this.onTransfersChanged?.(this.getTransferList());
    this.onToast?.(`Sent ${tx.files.length} item(s) to ${tx.peerName}!`, 'success');
  }

  async _persistSendState(tx) {
    await this.storage.saveTransferRecord({
      transferId: tx.transferId,
      direction: 'send',
      peerId: tx.peerId,
      peerName: tx.peerName,
      chunkSize: tx.chunkSize || CHUNK_SIZE,
      files: tx.files.map((f) => ({
        index: f.index,
        name: f.name,
        relativePath: f.relativePath,
        size: f.size,
        mime: f.mime,
        sentBytes: f.sentBytes || 0,
        completed: f.completed,
      })),
      totalBytes: tx.totalBytes,
      transferredBytes: tx.transferredBytes,
      saltB64: tx.saltB64,
      hasPassword: tx.hasPassword,
      hasSenderHandles: Boolean(tx.hasSenderHandles),
      mode: tx.mode,
      status: tx.status,
      createdAt: tx.createdAt,
    });
  }

  async _persistReceiveState(tx) {
    await this.storage.saveTransferRecord({
      transferId: tx.transferId,
      direction: 'receive',
      peerId: tx.peerId,
      peerName: tx.peerName,
      chunkSize: tx.chunkSize || CHUNK_SIZE,
      files: tx.files.map((f) => ({
        index: f.index,
        name: f.name,
        relativePath: f.relativePath,
        size: f.size,
        mime: f.mime,
        receivedBytes: f.receivedBytes,
        completed: f.completed,
      })),
      totalBytes: tx.totalBytes,
      transferredBytes: tx.transferredBytes,
      saltB64: tx.saltB64,
      hasPassword: tx.hasPassword,
      mode: tx.mode,
      status: tx.status,
      createdAt: tx.createdAt,
    });
  }

  async onPeerDisconnected(peerId) {
    let changed = false;
    for (const tx of this.transfers.values()) {
      if (tx.peerId === peerId && (tx.status === 'in_progress' || tx.status === 'paused')) {
        tx.status = 'interrupted';
        tx.speedBps = 0;
        tx.etaSeconds = null;
        if (tx.direction === 'receive') {
          const pending = this.writeQueues.get(tx.transferId);
          if (pending) await pending;
          await this.storage.closeTransferWritables(tx.transferId);
          await this._persistReceiveState(tx);
        } else if (tx.hasSenderHandles) {
          await this._persistSendState(tx);
        }
        changed = true;
      }
    }
    if (changed) {
      this.onTransfersChanged?.(this.getTransferList());
    }
  }

  async _hydrateSenderTx(tx, session, password = '', allowPermissionPrompt = false) {
    if (!tx.salt4 && tx.saltB64) {
      tx.salt4 = fromBase64(tx.saltB64).subarray(0, 4);
    }
    tx.mode = session.e2eeSession.mode;
    if (tx.hasPassword) {
      if (password) {
        tx.transferKey = await this.crypto.derivePasswordKey(password, tx.saltB64, tx.mode);
      } else if (!tx.transferKey) {
        throw new Error('Password required to resume this protected transfer.');
      }
    } else if (!tx.transferKey) {
      tx.transferKey = session.e2eeSession.sessionKey;
    }

    const needsFiles = tx.files.some((f) => !f.file);
    if (!needsFiles) return true;

    const handleMap = await this.storage.getSenderHandles?.(tx.transferId);
    if (!handleMap || handleMap.size === 0) {
      throw new Error('Source files are unavailable after reload. Please re-select files.');
    }

    for (const f of tx.files) {
      if (f.file) continue;
      const handle = handleMap.get(f.index);
      if (!handle) {
        throw new Error('Missing file handle after reload.');
      }
      if (typeof handle.queryPermission === 'function') {
        let perm = await handle.queryPermission({ mode: 'read' });
        if (perm !== 'granted' && allowPermissionPrompt && typeof handle.requestPermission === 'function') {
          perm = await handle.requestPermission({ mode: 'read' });
        }
        if (perm !== 'granted') {
          return false;
        }
      }
      f.fileHandle = handle;
      f.file = await handle.getFile();
    }
    return true;
  }

  async onPeerReconnected(session) {
    // Check if either side has interrupted transfers with this peer to offer seamless resume
    const peerId = session.remotePeer.peerId;
    for (const tx of this.transfers.values()) {
      if (tx.peerId === peerId && tx.direction === 'send' && tx.status === 'interrupted') {
        if (tx.hasPassword && !tx.transferKey) continue;
        const ready = await this._hydrateSenderTx(tx, session, '', false).catch(() => false);
        if (!ready) continue;
        await session.sendControl({
          type: 'transfer-resume-probe',
          transferId: tx.transferId,
        });
      }
    }
  }

  async _onResumeProbe(session, msg) {
    const tx = this.transfers.get(msg.transferId);
    if (!tx || tx.direction !== 'receive' || tx.status === 'completed') return;

    // Rehydrate salt4 and transferKey if restored from IndexedDB
    if (!tx.salt4 && tx.saltB64) {
      tx.salt4 = fromBase64(tx.saltB64).subarray(0, 4);
    }
    if (!tx.transferKey && !tx.hasPassword) {
      tx.transferKey = session.e2eeSession.sessionKey;
      tx.mode = session.e2eeSession.mode;
    }

    if (tx.hasPassword && !tx.transferKey) {
      // Prompt user again if page reloaded during password-protected transfer
      return;
    }

    await this.requestResume(tx.transferId, session);
  }

  async requestResume(transferId, explicitSession = null, password = '') {
    const tx = this.transfers.get(transferId);
    if (!tx) throw new Error('Transfer not found');
    const session = explicitSession || this.getPeerSession(tx.peerId);
    if (!session || !session.isReady()) {
      throw new Error('Peer must be connected to resume transfer.');
    }

    if (tx.direction === 'send') {
      const hydrated = await this._hydrateSenderTx(tx, session, password, true);
      if (!hydrated) {
        throw new Error('Read permission denied for source files.');
      }
      await session.sendControl({
        type: 'transfer-resume-probe',
        transferId: tx.transferId,
      });
      return;
    }

    if (!tx.salt4 && tx.saltB64) {
      tx.salt4 = fromBase64(tx.saltB64).subarray(0, 4);
    }
    tx.mode = session.e2eeSession.mode;
    if (tx.hasPassword) {
      if (password) {
        tx.transferKey = await this.crypto.derivePasswordKey(password, tx.saltB64, tx.mode);
      } else if (!tx.transferKey) {
        throw new Error('Password required to resume this protected transfer.');
      }
    } else {
      tx.transferKey = session.e2eeSession.sessionKey;
    }

    const chunkSize = tx.chunkSize || CHUNK_SIZE;
    const resumeOffsets = [];
    for (const fileEntry of tx.files) {
      const received = fileEntry.receivedBytes || 0;
      let tailHash = '';
      if (received > 0 && received < fileEntry.size) {
        const tailBytes = await this.storage.readTailBytes(
          tx.transferId,
          fileEntry.index,
          received,
          TAIL_VERIFY_BYTES,
          tx.targetDirHandle,
          fileEntry.relativePath
        );
        if (tailBytes.length > 0) {
          tailHash = await sha256Hex(tailBytes);
        } else {
          fileEntry.receivedBytes = 0;
        }
      }
      fileEntry.receivedChunks = new Set();
      fileEntry.contiguousChunkIndex = Math.floor((fileEntry.receivedBytes || 0) / chunkSize);
      resumeOffsets.push({
        index: fileEntry.index,
        receivedBytes: fileEntry.receivedBytes || 0,
        tailHash,
      });
    }

    tx.transferredBytes = tx.files.reduce((sum, f) => sum + (f.receivedBytes || 0), 0);
    tx.status = 'in_progress';
    tx.paused = false;
    await this._persistReceiveState(tx);
    this.onTransfersChanged?.(this.getTransferList());

    await session.sendControl({
      type: 'transfer-resume-ready',
      transferId: tx.transferId,
      resumeOffsets,
    });
  }

  async _onResumeReady(session, msg) {
    await this._onTransferAccept(session, msg);
  }

  async _onResetOffsets(session, msg) {
    const tx = this.transfers.get(msg.transferId);
    if (!tx || tx.direction !== 'receive') return;

    const pending = this.writeQueues.get(tx.transferId);
    if (pending) await pending;

    for (const idx of msg.fileIndices || []) {
      const f = tx.files[idx];
      if (!f) continue;
      f.receivedBytes = 0;
      f.uniqueBytesReceived = 0;
      f.contiguousChunkIndex = 0;
      f.receivedChunks = new Set();
      f.completed = f.size === 0;
    }
    tx.transferredBytes = tx.files.reduce((sum, f) => sum + (f.receivedBytes || 0), 0);
    await this._persistReceiveState(tx);
    this.onTransfersChanged?.(this.getTransferList());

    if (session?.isReady?.()) {
      await session
        .sendControl({
          type: 'transfer-reset-ack',
          transferId: tx.transferId,
        })
        .catch(() => {});
    }
  }

  async togglePause(transferId) {
    const tx = this.transfers.get(transferId);
    if (!tx) return;
    tx.paused = !tx.paused;
    tx.status = tx.paused ? 'paused' : 'in_progress';
    tx.speedBps = 0;
    tx.etaSeconds = null;
    this.onTransfersChanged?.(this.getTransferList());

    const session = this.getPeerSession(tx.peerId);
    if (session?.isReady()) {
      await session.sendControl({
        type: tx.paused ? 'transfer-pause' : 'transfer-resume',
        transferId,
      });
    }
  }

  _onRemotePause(transferId, paused) {
    const tx = this.transfers.get(transferId);
    if (!tx) return;
    tx.paused = paused;
    tx.status = paused ? 'paused' : 'in_progress';
    if (paused) {
      tx.speedBps = 0;
      tx.etaSeconds = null;
    }
    this.onTransfersChanged?.(this.getTransferList());
  }

  async cancelTransfer(transferId) {
    const tx = this.transfers.get(transferId);
    if (!tx) return;
    tx.cancelled = true;
    tx.status = 'cancelled';
    tx.speedBps = 0;
    tx.etaSeconds = null;

    const session = this.getPeerSession(tx.peerId);
    if (session?.isReady()) {
      await session.sendControl({ type: 'transfer-cancel', transferId }).catch(() => {});
    }
    this.revokePreparedDownloads(transferId);
    if (tx.direction === 'receive' || tx.hasSenderHandles) {
      await this.storage.deleteTransferData(transferId);
    }
    this.onTransfersChanged?.(this.getTransferList());
  }

  async _onRemoteCancel(transferId) {
    const tx = this.transfers.get(transferId);
    if (!tx) return;
    tx.cancelled = true;
    tx.status = 'cancelled';
    tx.speedBps = 0;
    tx.etaSeconds = null;
    this.revokePreparedDownloads(transferId);
    if (tx.direction === 'receive' || tx.hasSenderHandles) {
      await this.storage.deleteTransferData(transferId);
    }
    this.onTransfersChanged?.(this.getTransferList());
    this.onToast?.(`Transfer cancelled by ${tx.peerName}.`, 'warning');
  }

  revokePreparedDownloads(transferId) {
    const entry = this.preparedDownloads.get(transferId);
    if (!entry) return;
    for (const item of entry.files.values()) {
      if (item?.url && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(item.url);
      }
    }
    if (entry.zip?.url && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(entry.zip.url);
    }
    this.preparedDownloads.delete(transferId);
  }

  async cleanupTransfer(transferId) {
    const tx = this.transfers.get(transferId);
    this.revokePreparedDownloads(transferId);
    this.transfers.delete(transferId);
    if (tx && (tx.direction === 'receive' || tx.hasSenderHandles)) {
      await this.storage.deleteTransferData(transferId);
    }
    this.onTransfersChanged?.(this.getTransferList());
  }

  async getPreviewBlob(transferId, fileIndex) {
    const tx = this.transfers.get(transferId);
    if (!tx) return null;
    const fileEntry = tx.files[fileIndex];
    if (!fileEntry) return null;

    const mime = inferMimeType(fileEntry.name, fileEntry.mime);
    const rawBlob = await this.storage.getCompletedBlob(
      transferId,
      fileIndex,
      mime,
      tx.targetDirHandle,
      fileEntry.relativePath
    );
    const blob = ensureBlobMime(rawBlob, { ...fileEntry, mime });
    return { blob, fileEntry: { ...fileEntry, mime } };
  }

  _getPreparedBucket(transferId) {
    let bucket = this.preparedDownloads.get(transferId);
    if (!bucket) {
      bucket = { files: new Map(), zip: null };
      this.preparedDownloads.set(transferId, bucket);
    }
    return bucket;
  }

  async prepareFileDownload(transferId, fileIndex) {
    const tx = this.transfers.get(transferId);
    if (!tx) throw new Error('Transfer not found.');
    const fileEntry = tx.files[fileIndex];
    if (!fileEntry) throw new Error('File entry not found.');

    const bucket = this._getPreparedBucket(transferId);
    if (bucket.files.has(fileIndex)) {
      return bucket.files.get(fileIndex);
    }

    const mime = inferMimeType(fileEntry.name, fileEntry.mime);
    const rawBlob = await this.storage.getCompletedBlob(
      transferId,
      fileIndex,
      mime,
      tx.targetDirHandle,
      fileEntry.relativePath
    );
    const blob = ensureBlobMime(rawBlob, { ...fileEntry, mime });
    const url = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : '';
    const prepared = { blob, url, filename: fileEntry.name, mime };
    bucket.files.set(fileIndex, prepared);
    return prepared;
  }

  async prepareZipDownload(transferId) {
    const tx = this.transfers.get(transferId);
    if (!tx) throw new Error('Transfer not found.');

    const bucket = this._getPreparedBucket(transferId);
    if (bucket.zip) {
      return bucket.zip;
    }

    const entries = [];
    for (const fileEntry of tx.files) {
      const prepared = await this.prepareFileDownload(transferId, fileEntry.index);
      entries.push({
        path: fileEntry.relativePath || fileEntry.name,
        blob: prepared.blob,
      });
    }

    const zipBlob = await buildZipBlob(entries);
    const url = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(zipBlob) : '';
    const prepared = {
      blob: zipBlob,
      url,
      filename: `beamdrop-${transferId.slice(0, 8)}.zip`,
      mime: 'application/zip',
    };
    bucket.zip = prepared;
    return prepared;
  }

  async prepareShareFiles(transferId) {
    const tx = this.transfers.get(transferId);
    if (!tx) throw new Error('Transfer not found.');
    if (typeof File !== 'function') {
      throw new Error('File sharing is not supported in this environment.');
    }

    const shareFiles = [];
    for (const fileEntry of tx.files) {
      const prepared = await this.prepareFileDownload(transferId, fileEntry.index);
      shareFiles.push(new File([prepared.blob], prepared.filename, { type: prepared.mime }));
    }
    return shareFiles;
  }

  async downloadFile(transferId, fileIndex) {
    const prepared = await this.prepareFileDownload(transferId, fileIndex);
    triggerAnchorDownload(prepared.url, prepared.filename);
    return prepared;
  }

  async downloadAllAsZip(transferId) {
    const prepared = await this.prepareZipDownload(transferId);
    triggerAnchorDownload(prepared.url, prepared.filename);
    return prepared;
  }
}
