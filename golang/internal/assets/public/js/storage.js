// Persistent Transfer State & Disk-Backed Chunk Storage (OPFS + IndexedDB fallback)
// Enables multi-GB file transfers with minimal RAM and byte-exact resume after interruptions.

const DB_NAME = 'beamdrop_store_v1';
const DB_VERSION = 2;

function openDb() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('transfers')) {
        db.createObjectStore('transfers', { keyPath: 'transferId' });
      }
      if (!db.objectStoreNames.contains('chunks')) {
        const store = db.createObjectStore('chunks', { keyPath: 'key' });
        store.createIndex('byTransferFile', ['transferId', 'fileIndex'], { unique: false });
        store.createIndex('byTransfer', 'transferId', { unique: false });
      }
      if (!db.objectStoreNames.contains('senderHandles')) {
        const handles = db.createObjectStore('senderHandles', { keyPath: 'key' });
        handles.createIndex('byTransfer', 'transferId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function canPickDirectory() {
  return typeof globalThis.showDirectoryPicker === 'function';
}

export async function supportsOpfsWritable() {
  let root = null;
  const probeName = '__beamdrop_probe__';
  try {
    if (!navigator.storage?.getDirectory) return false;
    root = await navigator.storage.getDirectory();
    const testHandle = await root.getFileHandle(probeName, { create: true });
    if (typeof testHandle.createWritable !== 'function') {
      return false;
    }
    const writable = await testHandle.createWritable({ keepExistingData: true });
    if (typeof writable.seek === 'function') {
      await writable.seek(0);
    }
    await writable.write(new Uint8Array([66, 68, 80, 49]));
    await writable.close();
    const file = await testHandle.getFile();
    return Boolean(file && file.size === 4);
  } catch {
    return false;
  } finally {
    if (root) {
      await root.removeEntry(probeName).catch(() => {});
    }
  }
}

function withMimeType(blob, mimeType) {
  if (!blob) return blob;
  const target =
    mimeType && mimeType !== 'application/octet-stream'
      ? mimeType
      : blob.type || mimeType || 'application/octet-stream';
  if (blob.type === target) return blob;
  return blob.slice(0, blob.size, target);
}

async function ensureSubdirectory(rootHandle, relativePath) {
  const parts = String(relativePath || '')
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p && p !== '.' && p !== '..');
  const fileName = parts.pop() || 'file';
  let dir = rootHandle;
  for (const segment of parts) {
    dir = await dir.getDirectoryHandle(segment, { create: true });
  }
  return { dir, fileName };
}

export class TransferStorage {
  constructor() {
    this.dbPromise = openDb().catch(() => null);
    this.opfsReady = null;
    this.memChunks = new Map();
    this.activeWritables = new Map();
  }

  async isOpfsAvailable() {
    if (this.opfsReady === null) {
      this.opfsReady = await supportsOpfsWritable();
    }
    return this.opfsReady;
  }

  async getStorageMode() {
    if (await this.isOpfsAvailable()) return 'OPFS (Disk-backed)';
    const db = await this.dbPromise;
    return db ? 'IndexedDB' : 'In-Memory';
  }

  async saveSenderHandles(transferId, files) {
    const db = await this.dbPromise;
    if (!db) return;
    const withHandles = (files || []).filter((f) => f.fileHandle);
    if (withHandles.length === 0) return;

    try {
      const tx = db.transaction('senderHandles', 'readwrite');
      const store = tx.objectStore('senderHandles');
      for (const f of withHandles) {
        store.put({
          key: `${transferId}:${f.index}`,
          transferId,
          fileIndex: f.index,
          handle: f.fileHandle,
        });
      }
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    } catch {
      // Ignore if browser refuses structured cloning handles
    }
  }

  async getSenderHandles(transferId) {
    const map = new Map();
    const db = await this.dbPromise;
    if (!db || !db.objectStoreNames.contains('senderHandles')) return map;
    try {
      const tx = db.transaction('senderHandles', 'readonly');
      const index = tx.objectStore('senderHandles').index('byTransfer');
      const rows = await txRequest(index.getAll(IDBKeyRange.only(transferId)));
      for (const row of rows || []) {
        if (row.handle) map.set(row.fileIndex, row.handle);
      }
    } catch {
      // Ignore handle read errors
    }
    return map;
  }

  async saveTransferRecord(record) {
    const db = await this.dbPromise;
    if (!db) return;
    const tx = db.transaction('transfers', 'readwrite');
    tx.objectStore('transfers').put({ ...record, updatedAt: Date.now() });
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }

  async getTransferRecord(transferId) {
    const db = await this.dbPromise;
    if (!db) return null;
    const tx = db.transaction('transfers', 'readonly');
    return txRequest(tx.objectStore('transfers').get(transferId));
  }

  async listResumableTransfers() {
    const db = await this.dbPromise;
    if (!db) return [];
    const tx = db.transaction('transfers', 'readonly');
    const all = await txRequest(tx.objectStore('transfers').getAll());
    return (all || [])
      .filter((t) => t.status === 'interrupted' || t.status === 'paused' || t.status === 'in_progress')
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async deleteTransferData(transferId) {
    await this.closeTransferWritables(transferId);

    const db = await this.dbPromise;
    if (db) {
      const stores = ['transfers', 'chunks'];
      if (db.objectStoreNames.contains('senderHandles')) stores.push('senderHandles');
      const tx = db.transaction(stores, 'readwrite');
      tx.objectStore('transfers').delete(transferId);
      const index = tx.objectStore('chunks').index('byTransfer');
      const keys = await txRequest(index.getAllKeys(IDBKeyRange.only(transferId)));
      for (const k of keys || []) {
        tx.objectStore('chunks').delete(k);
      }
      if (db.objectStoreNames.contains('senderHandles')) {
        const hIndex = tx.objectStore('senderHandles').index('byTransfer');
        const hKeys = await txRequest(hIndex.getAllKeys(IDBKeyRange.only(transferId)));
        for (const k of hKeys || []) {
          tx.objectStore('senderHandles').delete(k);
        }
      }
      await new Promise((resolve) => {
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
    }

    if (await this.isOpfsAvailable()) {
      try {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry(`transfer_${transferId}`, { recursive: true });
      } catch {
        // Ignore missing directory
      }
    }

    for (const key of Array.from(this.memChunks.keys())) {
      if (key.startsWith(`${transferId}:`)) {
        this.memChunks.delete(key);
      }
    }
  }

  async openFileSink(transferId, fileIndex, relativePath, targetDirHandle = null) {
    const sinkKey = `${transferId}:${fileIndex}`;
    if (this.activeWritables.has(sinkKey)) {
      return this.activeWritables.get(sinkKey);
    }

    if (targetDirHandle) {
      const { dir, fileName } = await ensureSubdirectory(targetDirHandle, relativePath);
      const handle = await dir.getFileHandle(fileName, { create: true });
      const writable = await handle.createWritable({ keepExistingData: true });
      const sink = { mode: 'fs-dir', handle, writable, cursor: -1 };
      this.activeWritables.set(sinkKey, sink);
      return sink;
    }

    if (await this.isOpfsAvailable()) {
      const root = await navigator.storage.getDirectory();
      const txDir = await root.getDirectoryHandle(`transfer_${transferId}`, { create: true });
      const handle = await txDir.getFileHandle(`file_${fileIndex}`, { create: true });
      const writable = await handle.createWritable({ keepExistingData: true });
      const sink = { mode: 'opfs', handle, writable, cursor: -1 };
      this.activeWritables.set(sinkKey, sink);
      return sink;
    }

    const db = await this.dbPromise;
    if (db) {
      const sink = { mode: 'idb' };
      this.activeWritables.set(sinkKey, sink);
      return sink;
    }

    const sink = { mode: 'memory' };
    this.memChunks.set(sinkKey, []);
    this.activeWritables.set(sinkKey, sink);
    return sink;
  }

  async writeChunk(transferId, fileIndex, offset, bytes, targetDirHandle = null, relativePath = '') {
    return this.writeBatch(
      transferId,
      fileIndex,
      [{ offset, data: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes) }],
      targetDirHandle,
      relativePath
    );
  }

  async writeBatch(transferId, fileIndex, items, targetDirHandle = null, relativePath = '') {
    if (!items || items.length === 0) return;
    const sink = await this.openFileSink(transferId, fileIndex, relativePath, targetDirHandle);

    if (sink.mode === 'fs-dir' || sink.mode === 'opfs') {
      // Sort by offset and merge contiguous runs into single writes
      const sorted = items.length > 1 ? [...items].sort((a, b) => a.offset - b.offset) : items;
      let runStart = sorted[0].offset;
      let runParts = [sorted[0].data];
      let runLen = sorted[0].data.length;

      const flushRun = async () => {
        if (sink.cursor !== runStart) {
          await sink.writable.seek(runStart);
        }
        if (runParts.length === 1) {
          await sink.writable.write(runParts[0]);
        } else {
          const merged = new Uint8Array(runLen);
          let pos = 0;
          for (const p of runParts) {
            merged.set(p, pos);
            pos += p.length;
          }
          await sink.writable.write(merged);
        }
        sink.cursor = runStart + runLen;
      };

      for (let i = 1; i < sorted.length; i++) {
        const cur = sorted[i];
        if (cur.offset === runStart + runLen) {
          runParts.push(cur.data);
          runLen += cur.data.length;
        } else {
          await flushRun();
          runStart = cur.offset;
          runParts = [cur.data];
          runLen = cur.data.length;
        }
      }
      await flushRun();
      return;
    }

    if (sink.mode === 'idb') {
      const db = await this.dbPromise;
      const tx = db.transaction('chunks', 'readwrite');
      const store = tx.objectStore('chunks');
      for (const { offset, data } of items) {
        const padOffset = String(offset).padStart(16, '0');
        store.put({
          key: `${transferId}:${fileIndex}:${padOffset}`,
          transferId,
          fileIndex,
          offset,
          data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        });
      }
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      return;
    }

    const list = this.memChunks.get(`${transferId}:${fileIndex}`) || [];
    for (const { offset, data } of items) {
      list.push({ offset, data });
    }
    this.memChunks.set(`${transferId}:${fileIndex}`, list);
  }

  async closeFileSink(transferId, fileIndex) {
    const sinkKey = `${transferId}:${fileIndex}`;
    const sink = this.activeWritables.get(sinkKey);
    if (!sink) return;
    if (sink.writable) {
      await sink.writable.close().catch(() => {});
    }
    this.activeWritables.delete(sinkKey);
  }

  async closeTransferWritables(transferId) {
    const prefix = `${transferId}:`;
    for (const [key, sink] of Array.from(this.activeWritables.entries())) {
      if (key.startsWith(prefix)) {
        if (sink.writable) {
          await sink.writable.close().catch(() => {});
        }
        this.activeWritables.delete(key);
      }
    }
  }

  async readTailBytes(transferId, fileIndex, receivedBytes, tailLen, targetDirHandle = null, relativePath = '') {
    if (receivedBytes <= 0) return new Uint8Array(0);
    const start = Math.max(0, receivedBytes - tailLen);

    if (targetDirHandle) {
      try {
        const { dir, fileName } = await ensureSubdirectory(targetDirHandle, relativePath);
        const handle = await dir.getFileHandle(fileName);
        const file = await handle.getFile();
        return new Uint8Array(await file.slice(start, receivedBytes).arrayBuffer());
      } catch {
        return new Uint8Array(0);
      }
    }

    if (await this.isOpfsAvailable()) {
      try {
        const root = await navigator.storage.getDirectory();
        const txDir = await root.getDirectoryHandle(`transfer_${transferId}`);
        const handle = await txDir.getFileHandle(`file_${fileIndex}`);
        const file = await handle.getFile();
        return new Uint8Array(await file.slice(start, receivedBytes).arrayBuffer());
      } catch {
        return new Uint8Array(0);
      }
    }

    const db = await this.dbPromise;
    if (db) {
      const tx = db.transaction('chunks', 'readonly');
      const index = tx.objectStore('chunks').index('byTransferFile');
      const rows = await txRequest(index.getAll(IDBKeyRange.only([transferId, fileIndex])));
      if (!rows || rows.length === 0) return new Uint8Array(0);
      rows.sort((a, b) => a.offset - b.offset);

      const needed = receivedBytes - start;
      const out = new Uint8Array(needed);
      let cursor = start;
      for (const row of rows) {
        const chunk = new Uint8Array(row.data);
        const rowStart = row.offset;
        const rowEnd = rowStart + chunk.length;
        if (rowEnd <= cursor) continue;
        if (rowStart > cursor) {
          return new Uint8Array(0);
        }
        const copyStart = cursor - rowStart;
        const copyEnd = Math.min(chunk.length, receivedBytes - rowStart);
        out.set(chunk.subarray(copyStart, copyEnd), cursor - start);
        cursor = rowStart + copyEnd;
        if (cursor >= receivedBytes) break;
      }
      return cursor >= receivedBytes ? out : new Uint8Array(0);
    }

    return new Uint8Array(0);
  }

  async getCompletedBlob(transferId, fileIndex, mimeType = 'application/octet-stream', targetDirHandle = null, relativePath = '') {
    await this.closeFileSink(transferId, fileIndex);

    if (targetDirHandle) {
      const { dir, fileName } = await ensureSubdirectory(targetDirHandle, relativePath);
      const handle = await dir.getFileHandle(fileName);
      return withMimeType(await handle.getFile(), mimeType);
    }

    if (await this.isOpfsAvailable()) {
      try {
        const root = await navigator.storage.getDirectory();
        const txDir = await root.getDirectoryHandle(`transfer_${transferId}`);
        const handle = await txDir.getFileHandle(`file_${fileIndex}`);
        return withMimeType(await handle.getFile(), mimeType);
      } catch (err) {
        const db = await this.dbPromise;
        if (!db && !this.memChunks.has(`${transferId}:${fileIndex}`)) {
          throw err;
        }
      }
    }

    const db = await this.dbPromise;
    if (db) {
      const tx = db.transaction('chunks', 'readonly');
      const index = tx.objectStore('chunks').index('byTransferFile');
      const rows = await txRequest(index.getAll(IDBKeyRange.only([transferId, fileIndex])));
      rows.sort((a, b) => a.offset - b.offset);
      return new Blob(rows.map((r) => r.data), { type: mimeType || 'application/octet-stream' });
    }

    const list = this.memChunks.get(`${transferId}:${fileIndex}`) || [];
    list.sort((a, b) => a.offset - b.offset);
    return new Blob(list.map((c) => c.data), { type: mimeType || 'application/octet-stream' });
  }
}
