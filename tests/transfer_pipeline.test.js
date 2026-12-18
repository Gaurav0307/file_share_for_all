import test from 'node:test';
import assert from 'node:assert/strict';
import { CryptoEngine } from '../public/js/crypto.js';
import { TransferManager, MAX_CLIPBOARD_CHARS, extractFileHandles, inferMimeType } from '../public/js/transfer.js';

function createMemoryStorage() {
  const records = new Map();
  const files = new Map();
  const senderHandles = new Map();

  return {
    async saveTransferRecord(rec) {
      records.set(rec.transferId, rec);
    },
    async listResumableTransfers() {
      return Array.from(records.values());
    },
    async saveSenderHandles(transferId, txFiles) {
      const map = new Map();
      for (const f of txFiles) {
        if (f.fileHandle) map.set(f.index, f.fileHandle);
      }
      senderHandles.set(transferId, map);
    },
    async getSenderHandles(transferId) {
      return senderHandles.get(transferId) || new Map();
    },
    async openFileSink(transferId, fileIndex) {
      const k = `${transferId}:${fileIndex}`;
      if (!files.has(k)) files.set(k, new Map());
      return { mode: 'memory' };
    },
    async writeBatch(transferId, fileIndex, items) {
      const k = `${transferId}:${fileIndex}`;
      if (!files.has(k)) files.set(k, new Map());
      const map = files.get(k);
      for (const { offset, data } of items) {
        map.set(offset, new Uint8Array(data));
      }
    },
    async closeFileSink() {},
    async closeTransferWritables() {},
    async readTailBytes() {
      return new Uint8Array(0);
    },
    async deleteTransferData(transferId) {
      records.delete(transferId);
      for (const k of Array.from(files.keys())) {
        if (k.startsWith(`${transferId}:`)) files.delete(k);
      }
    },
    async getCompletedBlob(transferId, fileIndex) {
      const map = files.get(`${transferId}:${fileIndex}`) || new Map();
      const sorted = Array.from(map.entries()).sort((a, b) => a[0] - b[0]);
      return new Blob(sorted.map(([, buf]) => buf));
    },
  };
}

function makeMockFile(name, bytes) {
  const blob = new Blob([bytes]);
  return {
    name,
    size: bytes.length,
    type: 'application/octet-stream',
    slice(start, end) {
      return blob.slice(start, end);
    },
  };
}

test('TransferManager pipelines 192KB chunks, handles unordered delivery, and completes 0-byte & multi-file transfers', async () => {
  const cryptoEngine = new CryptoEngine();
  const idA = await cryptoEngine.createHandshakeIdentity();
  const idB = await cryptoEngine.createHandshakeIdentity();
  const e2eeA = await cryptoEngine.derivePeerSession(idA, idB, 'peer_alpha_1', 'peer_beta_02');
  const e2eeB = await cryptoEngine.derivePeerSession(idB, idA, 'peer_beta_02', 'peer_alpha_1');

  const senderStorage = createMemoryStorage();
  const receiverStorage = createMemoryStorage();

  let receiverMgr;
  let senderMgr;

  const senderSession = {
    remotePeer: { peerId: 'peer_beta_02', deviceName: 'Receiver' },
    e2eeSession: e2eeA,
    isReady: () => true,
    getOptimalChunkSize: () => 192 * 1024,
    async sendControl(msg) {
      if (msg.type === 'transfer-complete') {
        flushRemaining();
      }
      queueMicrotask(() => receiverMgr.handleControlMessage(receiverSession, msg));
    },
    async sendBinary(frame) {
      // Simulate slight unordered delivery by reversing consecutive pairs
      pendingFrames.push(new Uint8Array(frame));
      if (pendingFrames.length >= 2) {
        const b = pendingFrames.pop();
        const a = pendingFrames.pop();
        queueMicrotask(() => receiverMgr.handleBinaryChunk(receiverSession, b));
        queueMicrotask(() => receiverMgr.handleBinaryChunk(receiverSession, a));
      }
    },
  };

  const pendingFrames = [];
  const flushRemaining = () => {
    while (pendingFrames.length > 0) {
      const f = pendingFrames.shift();
      receiverMgr.handleBinaryChunk(receiverSession, f);
    }
  };

  const receiverSession = {
    remotePeer: { peerId: 'peer_alpha_1', deviceName: 'Sender' },
    e2eeSession: e2eeB,
    isReady: () => true,
    async sendControl(msg) {
      queueMicrotask(() => senderMgr.handleControlMessage(senderSession, msg));
    },
  };

  let receivedTransferId = null;
  let completedResolve;
  let senderCompletedResolve;
  const completedPromise = new Promise((res) => {
    completedResolve = res;
  });
  const senderCompletedPromise = new Promise((res) => {
    senderCompletedResolve = res;
  });

  senderMgr = new TransferManager({
    cryptoEngine,
    storage: senderStorage,
    getPeerSession: () => senderSession,
    onTransfersChanged: (list) => {
      const tx = list[0];
      if (tx?.status === 'completed') {
        senderCompletedResolve(tx);
      }
    },
  });

  receiverMgr = new TransferManager({
    cryptoEngine,
    storage: receiverStorage,
    getPeerSession: () => receiverSession,
    onIncomingOffer: async ({ accept, verifyPassword }) => {
      assert.equal(await verifyPassword('secret-pass'), true);
      assert.equal(await verifyPassword('bad-pass'), false);
      await accept();
    },
    onTransfersChanged: (list) => {
      const tx = list.find((t) => t.transferId === receivedTransferId);
      if (tx?.status === 'completed') {
        completedResolve(tx);
      }
    },
  });

  // 500 KB random payload (3 chunks at 192KB) + 0-byte empty file
  const payloadBytes = new Uint8Array(500 * 1024);
  for (let i = 0; i < payloadBytes.length; i++) {
    payloadBytes[i] = (i * 31 + 7) & 0xff;
  }

  const outTx = await senderMgr.startOutgoingTransfer({
    peerId: 'peer_beta_02',
    peerName: 'Receiver',
    password: 'secret-pass',
    stagedFiles: [
      { file: makeMockFile('big.bin', payloadBytes), relativePath: 'Folder/big.bin' },
      { file: makeMockFile('empty.txt', new Uint8Array(0)), relativePath: 'Folder/empty.txt' },
    ],
  });
  receivedTransferId = outTx.transferId;

  const [doneTx, doneSenderTx] = await Promise.all([completedPromise, senderCompletedPromise]);
  assert.equal(doneTx.files.length, 2);
  assert.equal(doneTx.files[0].completed, true);
  assert.equal(doneTx.files[1].completed, true);
  assert.equal(doneSenderTx.transferredBytes, payloadBytes.length);
  assert.equal(doneSenderTx.status, 'completed');

  const blob0 = await receiverStorage.getCompletedBlob(receivedTransferId, 0);
  const actualBytes = new Uint8Array(await blob0.arrayBuffer());
  assert.equal(actualBytes.length, payloadBytes.length);
  assert.deepEqual(actualBytes, payloadBytes);

  const blob1 = await receiverStorage.getCompletedBlob(receivedTransferId, 1);
  assert.equal(blob1.size, 0);
});

test('TransferManager sends and receives E2EE clipboard text and enforces limits', async () => {
  const cryptoEngine = new CryptoEngine();
  const idA = await cryptoEngine.createHandshakeIdentity();
  const idB = await cryptoEngine.createHandshakeIdentity();
  const e2eeA = await cryptoEngine.derivePeerSession(idA, idB, 'peer_alpha_1', 'peer_beta_02');
  const e2eeB = await cryptoEngine.derivePeerSession(idB, idA, 'peer_beta_02', 'peer_alpha_1');

  let receiverMgr;
  let receivedClipboardResolve;
  const receivedClipboardPromise = new Promise((res) => {
    receivedClipboardResolve = res;
  });

  const senderSession = {
    remotePeer: { peerId: 'peer_beta_02', deviceName: 'Receiver Phone' },
    e2eeSession: e2eeA,
    isReady: () => true,
    async sendControl(msg) {
      queueMicrotask(() => receiverMgr.handleControlMessage(receiverSession, msg));
    },
  };

  const receiverSession = {
    remotePeer: { peerId: 'peer_alpha_1', deviceName: 'Sender Laptop' },
    e2eeSession: e2eeB,
    isReady: () => true,
    async sendControl() {},
  };

  const senderMgr = new TransferManager({
    cryptoEngine,
    storage: createMemoryStorage(),
    getPeerSession: () => senderSession,
  });

  receiverMgr = new TransferManager({
    cryptoEngine,
    storage: createMemoryStorage(),
    getPeerSession: () => receiverSession,
    onClipboardReceived: (item) => receivedClipboardResolve(item),
  });

  await assert.rejects(() => senderMgr.sendClipboard({ peerId: 'peer_beta_02', text: '' }));
  await assert.rejects(() =>
    senderMgr.sendClipboard({ peerId: 'peer_beta_02', text: 'x'.repeat(MAX_CLIPBOARD_CHARS + 1) })
  );

  const sent = await senderMgr.sendClipboard({
    peerId: 'peer_beta_02',
    text: 'https://example.com/share?code=1234',
  });
  assert.equal(sent.direction, 'send');

  const received = await receivedClipboardPromise;
  assert.equal(received.direction, 'receive');
  assert.equal(received.peerName, 'Sender Laptop');
  assert.equal(received.text, 'https://example.com/share?code=1234');
});

test('extractFileHandles, sender reload resume, and getPreviewBlob work end-to-end', async () => {
  const cryptoEngine = new CryptoEngine();
  const idA = await cryptoEngine.createHandshakeIdentity();
  const idB = await cryptoEngine.createHandshakeIdentity();
  const e2eeA = await cryptoEngine.derivePeerSession(idA, idB, 'peer_alpha_1', 'peer_beta_02');
  const e2eeB = await cryptoEngine.derivePeerSession(idB, idA, 'peer_beta_02', 'peer_alpha_1');

  const content = new TextEncoder().encode('Previewable hello text content for sender reload resume!');
  const mockFileHandle = {
    async queryPermission() {
      return 'prompt';
    },
    async requestPermission() {
      return 'granted';
    },
    async getFile() {
      return makeMockFile('note.txt', content);
    },
  };

  const extracted = await extractFileHandles([mockFileHandle]);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].fileHandle, mockFileHandle);

  const senderStorage = createMemoryStorage();
  const receiverStorage = createMemoryStorage();

  // Simulate persisted interrupted sender & receiver records across a tab reload
  const transferId = '0123456789abcdef0123456789abcdef';
  const saltB64 = Buffer.from('1234567890abcdef').toString('base64');

  await senderStorage.saveSenderHandles(transferId, [{ index: 0, fileHandle: mockFileHandle }]);
  await senderStorage.saveTransferRecord({
    transferId,
    direction: 'send',
    peerId: 'peer_beta_02',
    peerName: 'Receiver',
    chunkSize: 64 * 1024,
    files: [{ index: 0, name: 'note.txt', relativePath: 'note.txt', size: content.length, mime: 'text/plain', sentBytes: 0, completed: false }],
    totalBytes: content.length,
    transferredBytes: 0,
    saltB64,
    hasPassword: false,
    hasSenderHandles: true,
    mode: e2eeA.mode,
    status: 'interrupted',
    createdAt: Date.now(),
  });

  await receiverStorage.saveTransferRecord({
    transferId,
    direction: 'receive',
    peerId: 'peer_alpha_1',
    peerName: 'Sender',
    chunkSize: 64 * 1024,
    files: [{ index: 0, name: 'note.txt', relativePath: 'note.txt', size: content.length, mime: 'text/plain', receivedBytes: 0, completed: false }],
    totalBytes: content.length,
    transferredBytes: 0,
    saltB64,
    hasPassword: false,
    mode: e2eeB.mode,
    status: 'interrupted',
    createdAt: Date.now(),
  });

  let senderMgr;
  let receiverMgr;
  let rxDoneResolve;
  const rxDone = new Promise((res) => {
    rxDoneResolve = res;
  });

  const senderSession = {
    remotePeer: { peerId: 'peer_beta_02', deviceName: 'Receiver' },
    e2eeSession: e2eeA,
    isReady: () => true,
    async sendControl(msg) {
      queueMicrotask(() => receiverMgr.handleControlMessage(receiverSession, msg));
    },
    async sendBinary(frame) {
      queueMicrotask(() => receiverMgr.handleBinaryChunk(receiverSession, new Uint8Array(frame)));
    },
  };

  const receiverSession = {
    remotePeer: { peerId: 'peer_alpha_1', deviceName: 'Sender' },
    e2eeSession: e2eeB,
    isReady: () => true,
    async sendControl(msg) {
      queueMicrotask(() => senderMgr.handleControlMessage(senderSession, msg));
    },
  };

  senderMgr = new TransferManager({
    cryptoEngine,
    storage: senderStorage,
    getPeerSession: () => senderSession,
  });
  receiverMgr = new TransferManager({
    cryptoEngine,
    storage: receiverStorage,
    getPeerSession: () => receiverSession,
    onTransfersChanged: (list) => {
      const tx = list.find((t) => t.transferId === transferId);
      if (tx?.status === 'completed') rxDoneResolve(tx);
    },
  });

  await senderMgr.init();
  await receiverMgr.init();
  assert.equal(senderMgr.transfers.get(transferId).status, 'interrupted');

  // Sender resumes after reload by re-hydrating FileSystemFileHandle
  await senderMgr.requestResume(transferId);
  const completedTx = await rxDone;
  assert.equal(completedTx.status, 'completed');

  const preview = await receiverMgr.getPreviewBlob(transferId, 0);
  assert.equal(preview.fileEntry.name, 'note.txt');
  assert.equal(await preview.blob.text(), 'Previewable hello text content for sender reload resume!');
});

test('inferMimeType, prepared multi-file ZIP/share helpers, and cleanupTransfer URL revocation', async () => {
  assert.equal(inferMimeType('photo.JPG', ''), 'image/jpeg');
  assert.equal(inferMimeType('doc.pdf', 'application/octet-stream'), 'application/pdf');
  assert.equal(inferMimeType('clip.mov', ''), 'video/quicktime');
  assert.equal(inferMimeType('custom.bin', 'application/x-custom'), 'application/x-custom');
  assert.equal(inferMimeType('unknown.xyz', ''), 'application/octet-stream');

  const store = createMemoryStorage();
  const transferId = 'abcdef0123456789abcdef0123456789';
  const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const txtBytes = new TextEncoder().encode('hello ios');

  await store.writeBatch(transferId, 0, [{ offset: 0, data: imgBytes }]);
  await store.writeBatch(transferId, 1, [{ offset: 0, data: txtBytes }]);

  const mgr = new TransferManager({
    cryptoEngine: new CryptoEngine(),
    storage: store,
    getPeerSession: () => null,
  });

  mgr.transfers.set(transferId, {
    transferId,
    direction: 'receive',
    status: 'completed',
    files: [
      { index: 0, name: 'pic.png', relativePath: 'album/pic.png', size: imgBytes.length, mime: 'application/octet-stream' },
      { index: 1, name: 'readme.md', relativePath: 'album/readme.md', size: txtBytes.length, mime: '' },
    ],
  });

  const file0 = await mgr.prepareFileDownload(transferId, 0);
  assert.equal(file0.mime, 'image/png');
  assert.equal(file0.blob.type, 'image/png');
  assert.equal(await mgr.prepareFileDownload(transferId, 0), file0);

  const preview1 = await mgr.getPreviewBlob(transferId, 1);
  assert.equal(preview1.blob.type, 'text/plain; charset=utf-8');

  const zipPrepared = await mgr.prepareZipDownload(transferId);
  assert.equal(zipPrepared.mime, 'application/zip');
  assert.equal(zipPrepared.filename, `beamdrop-${transferId.slice(0, 8)}.zip`);
  const zipHead = new Uint8Array(await zipPrepared.blob.slice(0, 4).arrayBuffer());
  assert.deepEqual(Array.from(zipHead), [0x50, 0x4b, 0x03, 0x04]);
  assert.equal(await mgr.prepareZipDownload(transferId), zipPrepared);

  const shareFiles = await mgr.prepareShareFiles(transferId);
  assert.equal(shareFiles.length, 2);
  assert.equal(shareFiles[0].name, 'pic.png');
  assert.equal(shareFiles[0].type, 'image/png');

  await mgr.cleanupTransfer(transferId);
  assert.equal(mgr.transfers.has(transferId), false);
  assert.equal(mgr.preparedDownloads.has(transferId), false);
});

test('TransferManager synchronizes receiver offset reset when resume tail hash mismatches', async () => {
  const cryptoEngine = new CryptoEngine();
  const idA = await cryptoEngine.createHandshakeIdentity();
  const idB = await cryptoEngine.createHandshakeIdentity();
  const e2eeA = await cryptoEngine.derivePeerSession(idA, idB, 'peer_alpha_1', 'peer_beta_02');
  const e2eeB = await cryptoEngine.derivePeerSession(idB, idA, 'peer_beta_02', 'peer_alpha_1');

  const fileBytes = new Uint8Array(96 * 1024);
  for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = (i * 7 + 13) & 0xff;

  const senderStorage = createMemoryStorage();
  const receiverStorage = createMemoryStorage();
  // Return mismatched tail bytes so sender forces reset to offset 0
  receiverStorage.readTailBytes = async () => new Uint8Array([9, 8, 7, 6]);

  const transferId = 'fedcba9876543210fedcba9876543210';
  const saltB64 = Buffer.from('abcdef0123456789').toString('base64');
  const chunkSize = 64 * 1024;

  // Receiver previously wrote stale/corrupted 64KB chunk 0 and paused at receivedBytes = 64KB
  await receiverStorage.writeBatch(transferId, 0, [{ offset: 0, data: new Uint8Array(chunkSize).fill(0xaa) }]);
  await receiverStorage.saveTransferRecord({
    transferId,
    direction: 'receive',
    peerId: 'peer_alpha_1',
    peerName: 'Sender',
    chunkSize,
    files: [{ index: 0, name: 'data.bin', relativePath: 'data.bin', size: fileBytes.length, mime: 'application/octet-stream', receivedBytes: chunkSize, completed: false }],
    totalBytes: fileBytes.length,
    transferredBytes: chunkSize,
    saltB64,
    hasPassword: false,
    mode: e2eeB.mode,
    status: 'interrupted',
    createdAt: Date.now(),
  });

  let senderMgr;
  let receiverMgr;
  let rxDoneResolve;
  const rxDone = new Promise((res) => {
    rxDoneResolve = res;
  });

  const senderSession = {
    remotePeer: { peerId: 'peer_beta_02', deviceName: 'Receiver' },
    e2eeSession: e2eeA,
    isReady: () => true,
    async sendControl(msg) {
      queueMicrotask(() => receiverMgr.handleControlMessage(receiverSession, msg));
    },
    async sendBinary(frame) {
      queueMicrotask(() => receiverMgr.handleBinaryChunk(receiverSession, new Uint8Array(frame)));
    },
  };

  const receiverSession = {
    remotePeer: { peerId: 'peer_alpha_1', deviceName: 'Sender' },
    e2eeSession: e2eeB,
    isReady: () => true,
    async sendControl(msg) {
      queueMicrotask(() => senderMgr.handleControlMessage(senderSession, msg));
    },
  };

  senderMgr = new TransferManager({
    cryptoEngine,
    storage: senderStorage,
    getPeerSession: () => senderSession,
  });
  receiverMgr = new TransferManager({
    cryptoEngine,
    storage: receiverStorage,
    getPeerSession: () => receiverSession,
    onTransfersChanged: (list) => {
      const tx = list.find((t) => t.transferId === transferId);
      if (tx?.status === 'completed') rxDoneResolve(tx);
    },
  });

  senderMgr.transfers.set(transferId, {
    transferId,
    direction: 'send',
    peerId: 'peer_beta_02',
    peerName: 'Receiver',
    chunkSize,
    files: [{ index: 0, name: 'data.bin', relativePath: 'data.bin', size: fileBytes.length, mime: 'application/octet-stream', file: makeMockFile('data.bin', fileBytes), sentBytes: chunkSize, completed: false }],
    totalBytes: fileBytes.length,
    transferredBytes: chunkSize,
    saltB64,
    salt4: Buffer.from(saltB64, 'base64').subarray(0, 4),
    hasPassword: false,
    mode: e2eeA.mode,
    transferKey: e2eeA.sessionKey,
    status: 'interrupted',
    createdAt: Date.now(),
  });

  await receiverMgr.init();
  await receiverMgr.requestResume(transferId);

  const completedTx = await rxDone;
  assert.equal(completedTx.status, 'completed');
  assert.equal(completedTx.transferredBytes, fileBytes.length);

  const blob = await receiverStorage.getCompletedBlob(transferId, 0);
  const receivedBytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(receivedBytes, fileBytes);
});
