import { CryptoEngine, hasWebCrypto } from './crypto.js';
import { TransferStorage, canPickDirectory } from './storage.js';
import { PeerSession } from './webrtc.js';
import {
  TransferManager,
  extractDirectoryHandle,
  extractDroppedFiles,
  extractFileHandles,
  normalizeSelectedFiles,
  formatBytes,
  formatDuration,
} from './transfer.js';
import { QrCameraScanner, extractPairCodeFromQr } from './qr.js';

const STORAGE_KEYS = {
  peerId: 'beamdrop_peer_id',
  deviceName: 'beamdrop_device_name',
  theme: 'beamdrop_theme',
  sound: 'beamdrop_sound',
  knownPaired: 'beamdrop_known_paired',
};

function detectDeviceMeta() {
  const ua = navigator.userAgent || '';
  const isMobile = /Android|iPhone|iPod|Mobile/i.test(ua);
  const isTablet = /iPad|Tablet/i.test(ua);
  const type = isTablet ? 'tablet' : isMobile ? 'mobile' : 'desktop';

  let platform = 'Device';
  if (/Android/i.test(ua)) platform = 'Android';
  else if (/iPhone/i.test(ua)) platform = 'iPhone';
  else if (/iPad/i.test(ua)) platform = 'iPad';
  else if (/Mac/i.test(ua)) platform = 'Mac';
  else if (/Windows/i.test(ua)) platform = 'Windows';
  else if (/Linux/i.test(ua)) platform = 'Linux';

  let browser = 'Browser';
  if (/Edg/i.test(ua)) browser = 'Edge';
  else if (/Chrome|CriOS/i.test(ua)) browser = 'Chrome';
  else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
  else if (/Safari/i.test(ua)) browser = 'Safari';

  return { type, defaultName: `${platform} ${browser}` };
}

function deviceEmoji(type) {
  if (type === 'mobile') return '📱';
  if (type === 'tablet') return '📲';
  return '💻';
}

function isAppleMobileDevice() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function canShareFiles(files) {
  try {
    return (
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      Array.isArray(files) &&
      files.length > 0 &&
      navigator.canShare({ files })
    );
  } catch {
    return false;
  }
}

function triggerWebShareSync(files, title = 'BeamDrop') {
  if (!canShareFiles(files)) {
    showToast('Direct file sharing is unavailable in this browser. Use Download instead.', 'warning');
    return;
  }
  try {
    Promise.resolve(navigator.share({ files, title })).catch((err) => {
      if (err?.name !== 'AbortError') {
        showToast(err?.message || 'Unable to open share sheet.', 'warning');
      }
    });
  } catch (err) {
    showToast(err?.message || 'Unable to open share sheet.', 'warning');
  }
}

function createPersistentPeerId() {
  let id = localStorage.getItem(STORAGE_KEYS.peerId);
  if (!id || !/^[a-zA-Z0-9_-]{8,64}$/.test(id)) {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(STORAGE_KEYS.peerId, id);
  }
  return id;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// --- App Initialization ---

const deviceMeta = detectDeviceMeta();
const localPeerId = createPersistentPeerId();
let localDeviceName = localStorage.getItem(STORAGE_KEYS.deviceName) || deviceMeta.defaultName;
let localPairCode = null;
let serverConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], lanUrls: [] };
let visiblePeers = [];
const selectedPeerIds = new Set();
let stagedFiles = [];
let ws = null;
let reconnectDelay = 1000;
let wsReconnectTimer = null;
let pendingNetworkRecovery = false;
let networkChangeTimer = null;
const pongWaiters = [];
let pendingJoinCode = new URLSearchParams(window.location.search).get('pair');
let pairingInProgress = null;
let deferredInstallPrompt = null;
let activeOfferHandler = null;
let renderTransfersTimer = null;
let prewarmedIdentity = null;

/** @type {Map<string, PeerSession>} */
const peerSessions = new Map();

const cryptoEngine = new CryptoEngine();
const storage = new TransferStorage();

function replenishPrewarmedIdentity() {
  cryptoEngine
    .createHandshakeIdentity()
    .then((id) => {
      prewarmedIdentity = id;
    })
    .catch(() => {});
}

const els = {
  signalingStatus: document.getElementById('signalingStatus'),
  myDeviceIcon: document.getElementById('myDeviceIcon'),
  myDeviceName: document.getElementById('myDeviceName'),
  deviceNameBtn: document.getElementById('deviceNameBtn'),
  lanShareBtn: document.getElementById('lanShareBtn'),
  diagnosticsBtn: document.getElementById('diagnosticsBtn'),
  soundToggleBtn: document.getElementById('soundToggleBtn'),
  soundIcon: document.getElementById('soundIcon'),
  installPwaBtn: document.getElementById('installPwaBtn'),
  themeToggleBtn: document.getElementById('themeToggleBtn'),
  themeIcon: document.getElementById('themeIcon'),
  insecureBanner: document.getElementById('insecureBanner'),

  peersList: document.getElementById('peersList'),
  selectAllPeersBtn: document.getElementById('selectAllPeersBtn'),
  quickPairOpenBtn: document.getElementById('quickPairOpenBtn'),
  selectedPeerHint: document.getElementById('selectedPeerHint'),
  clearStagedBtn: document.getElementById('clearStagedBtn'),
  dropzone: document.getElementById('dropzone'),
  pickFilesBtn: document.getElementById('pickFilesBtn'),
  pickFolderBtn: document.getElementById('pickFolderBtn'),
  fileInput: document.getElementById('fileInput'),
  folderInput: document.getElementById('folderInput'),
  stagedSummary: document.getElementById('stagedSummary'),
  stagedCountLabel: document.getElementById('stagedCountLabel'),
  stagedSizeLabel: document.getElementById('stagedSizeLabel'),
  stagedList: document.getElementById('stagedList'),

  usePasswordCheck: document.getElementById('usePasswordCheck'),
  passwordWrap: document.getElementById('passwordWrap'),
  transferPasswordInput: document.getElementById('transferPasswordInput'),
  togglePwdVisBtn: document.getElementById('togglePwdVisBtn'),
  sendTransferBtn: document.getElementById('sendTransferBtn'),

  clipboardHint: document.getElementById('clipboardHint'),
  clearClipboardBtn: document.getElementById('clearClipboardBtn'),
  clipboardInput: document.getElementById('clipboardInput'),
  clipboardCharCount: document.getElementById('clipboardCharCount'),
  pasteSendClipboardBtn: document.getElementById('pasteSendClipboardBtn'),
  sendClipboardBtn: document.getElementById('sendClipboardBtn'),
  clipboardList: document.getElementById('clipboardList'),

  myQrContainer: document.getElementById('myQrContainer'),
  myPairCode: document.getElementById('myPairCode'),
  copyPairLinkBtn: document.getElementById('copyPairLinkBtn'),
  refreshPairCodeBtn: document.getElementById('refreshPairCodeBtn'),
  joinPairForm: document.getElementById('joinPairForm'),
  pairCodeInput: document.getElementById('pairCodeInput'),
  connectPairBtn: document.getElementById('connectPairBtn'),
  scanQrBtn: document.getElementById('scanQrBtn'),

  transfersList: document.getElementById('transfersList'),
  activeTxBadge: document.getElementById('activeTxBadge'),
  mobileTxBadge: document.getElementById('mobileTxBadge'),

  incomingModal: document.getElementById('incomingModal'),
  incomingSecurityPill: document.getElementById('incomingSecurityPill'),
  incomingSenderLine: document.getElementById('incomingSenderLine'),
  incomingSummaryCount: document.getElementById('incomingSummaryCount'),
  incomingSummarySize: document.getElementById('incomingSummarySize'),
  incomingFileList: document.getElementById('incomingFileList'),
  incomingPasswordBox: document.getElementById('incomingPasswordBox'),
  incomingPasswordInput: document.getElementById('incomingPasswordInput'),
  incomingPasswordError: document.getElementById('incomingPasswordError'),
  declineTransferBtn: document.getElementById('declineTransferBtn'),
  acceptDirTransferBtn: document.getElementById('acceptDirTransferBtn'),
  acceptTransferBtn: document.getElementById('acceptTransferBtn'),

  scannerModal: document.getElementById('scannerModal'),
  scannerVideo: document.getElementById('scannerVideo'),
  scannerStatusText: document.getElementById('scannerStatusText'),
  closeScannerBtn: document.getElementById('closeScannerBtn'),

  lanModal: document.getElementById('lanModal'),
  lanQrWrap: document.getElementById('lanQrWrap'),
  lanUrlList: document.getElementById('lanUrlList'),
  closeLanBtn: document.getElementById('closeLanBtn'),

  renameModal: document.getElementById('renameModal'),
  renameForm: document.getElementById('renameForm'),
  renameInput: document.getElementById('renameInput'),
  closeRenameBtn: document.getElementById('closeRenameBtn'),
  cancelRenameBtn: document.getElementById('cancelRenameBtn'),

  previewModal: document.getElementById('previewModal'),
  previewTitle: document.getElementById('previewTitle'),
  previewMeta: document.getElementById('previewMeta'),
  previewBody: document.getElementById('previewBody'),
  closePreviewBtn: document.getElementById('closePreviewBtn'),
  closePreviewFooterBtn: document.getElementById('closePreviewFooterBtn'),
  previewShareBtn: document.getElementById('previewShareBtn'),
  previewDownloadBtn: document.getElementById('previewDownloadBtn'),

  saveReadyModal: document.getElementById('saveReadyModal'),
  saveReadyTitle: document.getElementById('saveReadyTitle'),
  saveReadyInfo: document.getElementById('saveReadyInfo'),
  closeSaveReadyBtn: document.getElementById('closeSaveReadyBtn'),
  closeSaveReadyFooterBtn: document.getElementById('closeSaveReadyFooterBtn'),
  saveReadyShareBtn: document.getElementById('saveReadyShareBtn'),
  saveReadyDownloadLink: document.getElementById('saveReadyDownloadLink'),

  diagnosticsModal: document.getElementById('diagnosticsModal'),
  diagBody: document.getElementById('diagBody'),
  closeDiagBtn: document.getElementById('closeDiagBtn'),
  closeDiagFooterBtn: document.getElementById('closeDiagFooterBtn'),
  refreshDiagBtn: document.getElementById('refreshDiagBtn'),

  toastStack: document.getElementById('toastStack'),
};

let soundEnabled = localStorage.getItem(STORAGE_KEYS.sound) !== 'false';

function applySoundUi() {
  if (els.soundIcon) {
    els.soundIcon.textContent = soundEnabled ? '🔔' : '🔕';
  }
}

applySoundUi();

els.soundToggleBtn?.addEventListener('click', () => {
  soundEnabled = !soundEnabled;
  localStorage.setItem(STORAGE_KEYS.sound, String(soundEnabled));
  applySoundUi();
  showToast(soundEnabled ? 'Notification sound enabled.' : 'Notification sound muted.', 'info');
});

function triggerAlertFeedback(kind = 'offer') {
  try {
    navigator.vibrate?.(kind === 'offer' ? [45, 35, 45] : [30]);
  } catch {
    // Ignore vibrate errors
  }
  if (!soundEnabled) return;
  try {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const freqs = kind === 'offer' ? [587.33, 880] : [659.25];
    freqs.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.11);
      gain.gain.setValueAtTime(0.001, now + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.11 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.11);
      osc.stop(now + idx * 0.11 + 0.24);
    });
    setTimeout(() => ctx.close().catch(() => {}), 600);
  } catch {
    // Ignore autoplay-blocked audio context
  }
}

function getSelectedPeers() {
  return visiblePeers.filter((p) => selectedPeerIds.has(p.peerId));
}

let clipboardHistory = [];

async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function showToast(message, variant = 'info', action = null) {
  const el = document.createElement('div');
  el.className = `toast toast-${variant}`;

  const span = document.createElement('span');
  span.textContent = message;
  el.appendChild(span);

  if (action && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'secondary-btn small';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      action.onClick();
      el.remove();
    });
    el.appendChild(btn);
  }

  els.toastStack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, action ? 7000 : 4200);
}

// --- Theme & PWA ---

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(STORAGE_KEYS.theme, theme);
  els.themeIcon.textContent = theme === 'dark' ? '☀️' : '🌙';
}

const savedTheme = localStorage.getItem(STORAGE_KEYS.theme) || 'dark';
applyTheme(savedTheme);

els.themeToggleBtn.addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  applyTheme(next);
});

if (!hasWebCrypto()) {
  els.insecureBanner.classList.remove('hidden');
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch((err) => {
    console.warn('SW registration skipped:', err);
  });
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  els.installPwaBtn.classList.remove('hidden');
});

els.installPwaBtn.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  els.installPwaBtn.classList.add('hidden');
});

// Mobile tabs
const tabButtons = document.querySelectorAll('.mobile-nav-btn');
const tabPanels = document.querySelectorAll('[data-tab-panel]');

function switchMobileTab(tabName) {
  tabButtons.forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tabName));
  tabPanels.forEach((panel) => panel.classList.toggle('tab-active', panel.dataset.tabPanel === tabName));
}

tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => switchMobileTab(btn.dataset.tab));
});
switchMobileTab('send');

els.quickPairOpenBtn.addEventListener('click', () => {
  if (window.innerWidth < 860) {
    switchMobileTab('pair');
  } else {
    els.pairCodeInput.focus();
  }
});

// --- Transfer Manager ---

const transferManager = new TransferManager({
  cryptoEngine,
  storage,
  getPeerSession: (peerId) => peerSessions.get(peerId),
  onTransfersChanged: (list) => scheduleRenderTransfers(list),
  onIncomingOffer: (offer) => openIncomingOfferModal(offer),
  onClipboardReceived: (item) => handleIncomingClipboard(item),
  onToast: (msg, type) => showToast(msg, type),
});

// --- Signaling & Peer Sessions ---

function setSignalingBadge(state, label) {
  els.signalingStatus.innerHTML = `<span class="dot dot-${state}"></span><span>${escapeHtml(label)}</span>`;
}

function getKnownPairedIds() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.knownPaired) || '[]');
  } catch {
    return [];
  }
}

function rememberPairedPeer(peerId) {
  const list = new Set(getKnownPairedIds());
  list.add(peerId);
  localStorage.setItem(STORAGE_KEYS.knownPaired, JSON.stringify(Array.from(list).slice(-15)));
}

function forgetPairedPeer(peerId) {
  const list = getKnownPairedIds().filter((id) => id !== peerId);
  localStorage.setItem(STORAGE_KEYS.knownPaired, JSON.stringify(list));
}

let pairTimeoutTimer = null;

function setConnectPairBusy(busy, label = 'Connect') {
  if (!els.connectPairBtn) return;
  els.connectPairBtn.disabled = busy;
  els.connectPairBtn.textContent = label;
}

function clearPairingAttempt() {
  if (pairTimeoutTimer) {
    clearTimeout(pairTimeoutTimer);
    pairTimeoutTimer = null;
  }
  pairingInProgress = null;
  setConnectPairBusy(false, 'Connect');
}

function startPairingWithCode(rawCode) {
  const code = extractPairCodeFromQr(String(rawCode || '')) || String(rawCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code || code.length < 4) {
    showToast('Enter a valid pairing code or link.', 'warning');
    return;
  }

  if (pairTimeoutTimer) {
    clearTimeout(pairTimeoutTimer);
  }
  pairingInProgress = { code };
  setConnectPairBusy(true, 'Pairing…');
  renderPeers();

  pairTimeoutTimer = setTimeout(() => {
    pairTimeoutTimer = null;
    if (pairingInProgress?.code === code) {
      clearPairingAttempt();
      renderPeers();
      showToast('Pairing request timed out. Check the code and try again.', 'warning');
    }
  }, 10_000);

  if (ws && ws.readyState === WebSocket.OPEN) {
    sendWs('join-pair-code', { code });
    showToast(`Connecting with code ${code}…`, 'info');
  } else {
    pendingJoinCode = code;
    showToast(`Waiting for server connection to pair (${code})…`, 'info');
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      connectSignaling();
    }
  }
}

function sendWs(type, payload = {}) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type, ...payload }));
  }
}

function disconnectPeerSession(peerId, { notifyRemote = true } = {}) {
  const existing = peerSessions.get(peerId);
  if (existing) {
    existing.destroy();
    peerSessions.delete(peerId);
  }
  transferManager.onPeerDisconnected(peerId);
  if (notifyRemote) {
    sendWs('signal', { to: peerId, payload: { disconnect: true } });
  }
  renderPeers();
  updateSendButton();
}

function getOrCreatePeerSession(peerInfo, initiateOffer = false) {
  let session = peerSessions.get(peerInfo.peerId);
  if (session) {
    if (!session.destroyed && session.connectionState !== 'failed' && session.connectionState !== 'closed') {
      session.remotePeer = peerInfo;
      return session;
    }
    session.destroy();
    peerSessions.delete(peerInfo.peerId);
  }

  const cachedId = prewarmedIdentity;
  prewarmedIdentity = null;
  replenishPrewarmedIdentity();

  session = new PeerSession({
    localPeerId,
    remotePeer: peerInfo,
    iceServers: serverConfig.iceServers,
    cryptoEngine,
    prewarmedIdentity: cachedId,
    sendSignal: (to, payload) => sendWs('signal', { to, payload }),
    onStateChange: (s) => {
      renderPeers();
      updateSendButton();
      if (s.isReady()) {
        transferManager.onPeerReconnected(s);
      } else if (s.connectionState === 'disconnected' || s.connectionState === 'failed') {
        transferManager.onPeerDisconnected(s.remotePeer.peerId);
      }
    },
    onControlMessage: (s, msg) => transferManager.handleControlMessage(s, msg),
    onBinaryChunk: (s, frame) => transferManager.handleBinaryChunk(s, frame),
    onRouteUpdate: () => {
      renderPeers();
      scheduleRenderTransfers(transferManager.getTransferList(), true);
    },
  });

  peerSessions.set(peerInfo.peerId, session);
  session.start(initiateOffer);
  return session;
}

function connectSignaling() {
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    try {
      ws.close();
    } catch {
      // Ignore close error
    }
  }

  const wsScheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsScheme}//${location.host}/ws`;
  setSignalingBadge('connecting', 'Connecting...');

  const currentWs = new WebSocket(wsUrl);
  ws = currentWs;

  currentWs.onopen = () => {
    if (ws !== currentWs) return;
    reconnectDelay = 1000;
    setSignalingBadge('online', 'Online · Ready');
    sendWs('hello', {
      peerId: localPeerId,
      deviceName: localDeviceName,
      deviceType: deviceMeta.type,
      knownPairedIds: getKnownPairedIds(),
    });
  };

  currentWs.onmessage = async (event) => {
    if (ws !== currentWs) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'pong':
        while (pongWaiters.length > 0) {
          pongWaiters.shift()(true);
        }
        break;

      case 'welcome':
        if (pendingJoinCode) {
          startPairingWithCode(pendingJoinCode);
          pendingJoinCode = null;
          const cleanUrl = new URL(window.location.href);
          cleanUrl.searchParams.delete('pair');
          history.replaceState({}, '', cleanUrl.toString());
        }
        if (pendingNetworkRecovery) {
          pendingNetworkRecovery = false;
          for (const session of peerSessions.values()) {
            session.onNetworkChanged();
          }
        }
        break;

      case 'pair-code':
        localPairCode = msg.code;
        renderMyPairCode();
        break;

      case 'peers-update': {
        visiblePeers = msg.peers || [];
        const validSet = new Set(visiblePeers.map((p) => p.peerId));
        for (const id of Array.from(selectedPeerIds)) {
          if (!validSet.has(id)) selectedPeerIds.delete(id);
        }
        if (selectedPeerIds.size === 0 && visiblePeers.length >= 1) {
          selectedPeerIds.add(visiblePeers[0].peerId);
        }
        renderPeers();
        updateSendButton();
        break;
      }

      case 'pair-matched':
        clearPairingAttempt();
        rememberPairedPeer(msg.peer.peerId);
        selectedPeerIds.add(msg.peer.peerId);
        getOrCreatePeerSession(msg.peer, Boolean(msg.initiator));
        renderPeers();
        updateSendButton();
        showToast(`Paired with ${msg.peer.deviceName}!`, 'success');
        if (window.innerWidth < 860) switchMobileTab('send');
        break;

      case 'pair-error':
        clearPairingAttempt();
        renderPeers();
        showToast(msg.message || 'Pairing failed', 'error');
        break;

      case 'unpaired': {
        forgetPairedPeer(msg.peerId);
        const old = peerSessions.get(msg.peerId);
        if (old) {
          old.destroy();
          peerSessions.delete(msg.peerId);
        }
        transferManager.onPeerDisconnected(msg.peerId);
        selectedPeerIds.delete(msg.peerId);
        visiblePeers = visiblePeers.filter((p) => p.peerId !== msg.peerId);
        if (selectedPeerIds.size === 0 && visiblePeers.length >= 1) {
          selectedPeerIds.add(visiblePeers[0].peerId);
        }
        renderPeers();
        updateSendButton();
        break;
      }

      case 'signal': {
        const peerInfo = visiblePeers.find((p) => p.peerId === msg.from) || {
          peerId: msg.from,
          deviceName: 'Remote Device',
          deviceType: 'desktop',
          via: 'paired',
        };
        if (msg.payload?.disconnect) {
          disconnectPeerSession(msg.from, { notifyRemote: false });
          showToast(`${peerInfo.deviceName} disconnected.`, 'info');
          break;
        }
        const session = getOrCreatePeerSession(peerInfo, false);
        await session.handleSignal(msg.payload);
        break;
      }

      case 'peer-offline': {
        const stale = peerSessions.get(msg.peerId);
        if (stale) {
          stale.destroy();
          peerSessions.delete(msg.peerId);
        }
        transferManager.onPeerDisconnected(msg.peerId);
        break;
      }

      case 'error':
        if (msg.message) showToast(msg.message, 'error');
        break;

      default:
        break;
    }
  };

  currentWs.onclose = () => {
    if (ws !== currentWs) return;
    while (pongWaiters.length > 0) {
      pongWaiters.shift()(false);
    }
    setSignalingBadge('offline', navigator.onLine ? 'Reconnecting...' : 'Offline · Waiting for network');
    wsReconnectTimer = setTimeout(connectSignaling, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.5, 10_000);
  };
}

// --- Rendering ---

function renderMyIdentity() {
  els.myDeviceIcon.textContent = deviceEmoji(deviceMeta.type);
  els.myDeviceName.textContent = localDeviceName;
}

function renderMyPairCode() {
  if (!localPairCode) return;
  const spaced = `${localPairCode.slice(0, 3)} ${localPairCode.slice(3)}`;
  els.myPairCode.textContent = spaced;
  const pairUrl = `${location.origin}/?pair=${encodeURIComponent(localPairCode)}`;
  els.myQrContainer.innerHTML = `<img src="/api/qr?text=${encodeURIComponent(pairUrl)}" alt="Pairing QR Code" />`;
}

function renderPeers() {
  if (els.selectAllPeersBtn) {
    const showSelectAll = visiblePeers.length > 1;
    els.selectAllPeersBtn.classList.toggle('hidden', !showSelectAll);
    if (showSelectAll) {
      const allSelected = visiblePeers.every((p) => selectedPeerIds.has(p.peerId));
      els.selectAllPeersBtn.textContent = allSelected ? 'Select 1' : `Select All (${visiblePeers.length})`;
    }
  }

  if (visiblePeers.length === 0 && !pairingInProgress) {
    els.peersList.innerHTML = `
      <div class="empty-state">
        <p>No paired devices yet</p>
        <span class="muted">Pair a device with a 6-character code or QR code to connect over Wi-Fi or the Internet.</span>
      </div>`;
    els.selectedPeerHint.textContent = 'Pair a device first, then choose files or folders';
    return;
  }

  els.peersList.innerHTML = '';

  if (pairingInProgress) {
    const pairingCard = document.createElement('div');
    pairingCard.className = 'peer-card pairing-card';
    pairingCard.innerHTML = `
      <div class="peer-card-head">
        <div class="peer-top">
          <div class="peer-avatar">🔗</div>
          <div style="min-width:0">
            <div class="peer-name">Pairing (${escapeHtml(pairingInProgress.code)})…</div>
            <div class="muted" style="font-size:0.74rem">Connecting to partner device</div>
          </div>
        </div>
      </div>
      <div class="peer-meta">
        <span class="badge badge-e2ee">Currently Pairing</span>
      </div>
    `;
    const cancelPairBtn = document.createElement('button');
    cancelPairBtn.type = 'button';
    cancelPairBtn.className = 'ghost-btn small';
    cancelPairBtn.textContent = 'Cancel';
    cancelPairBtn.addEventListener('click', () => {
      pendingJoinCode = null;
      clearPairingAttempt();
      renderPeers();
    });
    const actionsRow = document.createElement('div');
    actionsRow.className = 'peer-actions';
    actionsRow.appendChild(cancelPairBtn);
    pairingCard.appendChild(actionsRow);
    els.peersList.appendChild(pairingCard);
  }

  for (const peer of visiblePeers) {
    const session = peerSessions.get(peer.peerId);
    const isSelected = selectedPeerIds.has(peer.peerId);
    const ready = session?.isReady();

    const stateBadge = ready
      ? `<span class="badge badge-wifi">Paired · ${escapeHtml(session.routeLabel)}</span>`
      : session
        ? `<span class="badge badge-e2ee">${escapeHtml(session.routeLabel || 'Connecting P2P…')}</span>`
        : '<span class="badge badge-paired">Paired · Disconnected</span>';

    const card = document.createElement('div');
    card.className = `peer-card${isSelected ? ' selected' : ''}`;
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');

    const head = document.createElement('div');
    head.className = 'peer-card-head';
    head.innerHTML = `
      <div class="peer-top">
        <div class="peer-avatar">${deviceEmoji(peer.deviceType)}</div>
        <div style="min-width:0">
          <div class="peer-name">${escapeHtml(peer.deviceName)}</div>
          <div class="muted" style="font-size:0.74rem">${escapeHtml(peer.deviceType)}</div>
        </div>
      </div>
    `;

    const meta = document.createElement('div');
    meta.className = 'peer-meta';
    meta.innerHTML = stateBadge;

    card.appendChild(head);
    card.appendChild(meta);

    if (session?.e2eeSession) {
      const fp = document.createElement('div');
      fp.className = 'fingerprint-line';
      fp.title = 'Safety Fingerprint';
      fp.textContent = session.e2eeSession.fingerprint;
      card.appendChild(fp);
    }

    const peerActions = document.createElement('div');
    peerActions.className = 'peer-actions';

    if (!session) {
      const connectBtn = document.createElement('button');
      connectBtn.type = 'button';
      connectBtn.className = 'secondary-btn small';
      connectBtn.textContent = 'Connect';
      connectBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectedPeerIds.add(peer.peerId);
        getOrCreatePeerSession(peer, true);
        renderPeers();
        updateSendButton();
      });
      peerActions.appendChild(connectBtn);
    } else {
      if (!ready) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'ghost-btn small';
        retryBtn.textContent = session.connectionState === 'failed' ? '↻ Retry P2P' : '↻ Reconnect';
        retryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          selectedPeerIds.add(peer.peerId);
          if (session.connectionState !== 'failed' && session.connectionState !== 'closed') {
            session.recoverIfStalled();
          } else {
            getOrCreatePeerSession(peer, true);
          }
          renderPeers();
        });
        peerActions.appendChild(retryBtn);
      }

      const disconnectBtn = document.createElement('button');
      disconnectBtn.type = 'button';
      disconnectBtn.className = ready ? 'secondary-btn small' : 'ghost-btn small';
      disconnectBtn.textContent = 'Disconnect';
      disconnectBtn.title = `Disconnect P2P connection with ${peer.deviceName}`;
      disconnectBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        disconnectPeerSession(peer.peerId, { notifyRemote: true });
        showToast(`Disconnected from ${peer.deviceName}.`, 'info');
      });
      peerActions.appendChild(disconnectBtn);
    }

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'danger-btn small';
    removeBtn.textContent = 'Remove';
    removeBtn.title = `Remove ${peer.deviceName}`;
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      forgetPairedPeer(peer.peerId);
      sendWs('unpair', { peerId: peer.peerId });
      showToast(`Removed ${peer.deviceName} from paired devices.`, 'info');
    });
    peerActions.appendChild(removeBtn);
    card.appendChild(peerActions);

    const selectPeer = () => {
      if (visiblePeers.length > 1) {
        if (selectedPeerIds.has(peer.peerId) && selectedPeerIds.size > 1) {
          selectedPeerIds.delete(peer.peerId);
        } else {
          selectedPeerIds.add(peer.peerId);
          getOrCreatePeerSession(peer, true);
        }
      } else {
        selectedPeerIds.add(peer.peerId);
        getOrCreatePeerSession(peer, true);
      }
      renderPeers();
      updateSendButton();
    };

    card.addEventListener('click', selectPeer);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectPeer();
      }
    });

    els.peersList.appendChild(card);
  }

  const chosenList = getSelectedPeers();
  if (chosenList.length === 1) {
    const chosen = chosenList[0];
    const s = peerSessions.get(chosen.peerId);
    els.selectedPeerHint.textContent = s?.isReady()
      ? `Ready to send to ${chosen.deviceName} (${s.e2eeSession.label})`
      : `Target: ${chosen.deviceName} (establishing encrypted P2P tunnel)`;
  } else if (chosenList.length > 1) {
    els.selectedPeerHint.textContent = `Broadcasting to ${chosenList.length} devices (${chosenList.map((p) => p.deviceName).join(', ')})`;
  }
}

function renderStagedFiles() {
  if (stagedFiles.length === 0) {
    els.stagedSummary.classList.add('hidden');
    els.clearStagedBtn.classList.add('hidden');
    updateSendButton();
    return;
  }

  const totalBytes = stagedFiles.reduce((sum, item) => sum + item.file.size, 0);
  els.stagedSummary.classList.remove('hidden');
  els.clearStagedBtn.classList.remove('hidden');
  els.stagedCountLabel.textContent = `${stagedFiles.length} ${stagedFiles.length === 1 ? 'item' : 'items'}`;
  els.stagedSizeLabel.textContent = formatBytes(totalBytes);

  const preview = stagedFiles.slice(0, 60);
  els.stagedList.innerHTML = preview
    .map(
      (item) => `
      <li>
        <span class="staged-path" title="${escapeHtml(item.relativePath)}">${escapeHtml(item.relativePath)}</span>
        <span class="muted">${formatBytes(item.file.size)}</span>
      </li>`
    )
    .join('');

  if (stagedFiles.length > 60) {
    const extra = document.createElement('li');
    extra.innerHTML = `<span class="muted">…and ${stagedFiles.length - 60} more files</span>`;
    els.stagedList.appendChild(extra);
  }

  updateSendButton();
}

function targetSummaryLabel(targets) {
  if (targets.length === 0) return '';
  if (targets.length === 1) return targets[0].deviceName;
  return `${targets.length} devices`;
}

function updateSendButton() {
  const targets = getSelectedPeers();
  if (targets.length === 0) {
    els.sendTransferBtn.disabled = true;
    els.sendTransferBtn.textContent = 'Select a Device Above';
  } else if (stagedFiles.length === 0) {
    els.sendTransferBtn.disabled = true;
    els.sendTransferBtn.textContent = `Add Files or Folder for ${targetSummaryLabel(targets)}`;
  } else {
    els.sendTransferBtn.disabled = false;
    els.sendTransferBtn.textContent = `Send ${stagedFiles.length} item(s) to ${targetSummaryLabel(targets)}`;
  }
  updateClipboardControls();
}

function isSafeHttpUrl(text) {
  const trimmed = String(text || '').trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function autoSizeClipboardInput() {
  const el = els.clipboardInput;
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(220, Math.max(88, el.scrollHeight))}px`;
}

function updateClipboardControls() {
  const targets = getSelectedPeers();
  const len = els.clipboardInput.value.length;
  const hasText = els.clipboardInput.value.trim().length > 0;
  if (els.clipboardCharCount) {
    els.clipboardCharCount.textContent = `${len.toLocaleString()} chars`;
  }
  autoSizeClipboardInput();
  els.pasteSendClipboardBtn.disabled = targets.length === 0;
  els.sendClipboardBtn.disabled = targets.length === 0 || !hasText;
  const label = targetSummaryLabel(targets);
  els.sendClipboardBtn.textContent = label ? `Send to ${label}` : 'Send Text';
  els.clipboardHint.textContent = label
    ? `Send text, code snippets, or URLs E2EE to ${label}`
    : 'Pair and select a device above to share clipboard text or links';
}

function renderClipboardList() {
  els.clearClipboardBtn.classList.toggle('hidden', clipboardHistory.length === 0);
  els.clipboardList.classList.toggle('hidden', clipboardHistory.length === 0);
  if (clipboardHistory.length === 0) {
    els.clipboardList.innerHTML = '';
    return;
  }

  els.clipboardList.innerHTML = '';
  for (const item of clipboardHistory) {
    const li = document.createElement('li');
    li.className = 'clip-item';

    const timeStr = new Date(item.timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    const dirLabel = item.direction === 'send' ? `Sent to ${item.peerName}` : `From ${item.peerName}`;

    const meta = document.createElement('div');
    meta.className = 'clip-meta';
    meta.innerHTML = `<span>${escapeHtml(dirLabel)}</span><span>${escapeHtml(timeStr)}</span>`;

    const pre = document.createElement('pre');
    pre.className = 'clip-body';
    pre.textContent = item.text;

    const actions = document.createElement('div');
    actions.className = 'clip-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'secondary-btn small';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      const ok = await copyTextToClipboard(item.text);
      showToast(ok ? 'Copied to clipboard!' : 'Copy failed — select and copy text manually.', ok ? 'success' : 'warning');
    });
    actions.appendChild(copyBtn);

    const safeUrl = isSafeHttpUrl(item.text);
    if (safeUrl) {
      const link = document.createElement('a');
      link.href = safeUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'ghost-btn small clip-link-btn';
      link.textContent = 'Open Link ↗';
      actions.appendChild(link);
    }

    li.appendChild(meta);
    li.appendChild(pre);
    li.appendChild(actions);
    els.clipboardList.appendChild(li);
  }
}

function addClipboardHistory(item) {
  clipboardHistory.unshift(item);
  if (clipboardHistory.length > 20) {
    clipboardHistory = clipboardHistory.slice(0, 20);
  }
  renderClipboardList();
}

function handleIncomingClipboard(item) {
  addClipboardHistory(item);
  triggerAlertFeedback('clip');
  const preview = item.text.length > 48 ? `${item.text.slice(0, 48)}…` : item.text;
  showToast(`📋 Clipboard from ${item.peerName}: ${preview}`, 'info', {
    label: 'Copy',
    onClick: async () => {
      const ok = await copyTextToClipboard(item.text);
      showToast(ok ? 'Copied to clipboard!' : 'Copy blocked by browser — tap Copy in Shared Clipboard.', ok ? 'success' : 'warning');
    },
  });
}

function getPreviewKind(fileEntry) {
  const mime = (fileEntry?.mime || '').toLowerCase();
  const name = (fileEntry?.name || '').toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|bmp|avif|heic|heif)$/.test(name)) return 'image';
  if (mime.startsWith('video/') || /\.(mp4|m4v|webm|mov|mkv)$/.test(name)) return 'video';
  if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac|aac)$/.test(name)) return 'audio';
  if (mime === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    /\.(txt|md|json|csv|log|xml|ya?ml|js|mjs|ts|jsx|tsx|py|html|htm|css|sh|env)$/.test(name)
  ) {
    return 'text';
  }
  return null;
}

function closeSaveReadyModal() {
  els.saveReadyModal?.classList.add('hidden');
  if (els.saveReadyShareBtn) {
    els.saveReadyShareBtn.onclick = null;
    els.saveReadyShareBtn.classList.add('hidden');
  }
  if (els.saveReadyDownloadLink) {
    els.saveReadyDownloadLink.removeAttribute('href');
    els.saveReadyDownloadLink.classList.add('hidden');
  }
}

function openSaveReadyModal({ title = 'Ready to Save', info = '', url = '', filename = '', shareFiles = null }) {
  if (!els.saveReadyModal) return;
  els.saveReadyTitle.textContent = title;
  els.saveReadyInfo.textContent = info;

  if (url && els.saveReadyDownloadLink) {
    els.saveReadyDownloadLink.href = url;
    els.saveReadyDownloadLink.download = filename || 'download';
    els.saveReadyDownloadLink.textContent = `⬇ Download ${filename || 'File'}`;
    els.saveReadyDownloadLink.classList.remove('hidden');
  } else {
    els.saveReadyDownloadLink?.classList.add('hidden');
  }

  if (els.saveReadyShareBtn && canShareFiles(shareFiles)) {
    els.saveReadyShareBtn.classList.remove('hidden');
    els.saveReadyShareBtn.onclick = () => triggerWebShareSync(shareFiles, filename || title);
  } else {
    els.saveReadyShareBtn?.classList.add('hidden');
  }

  els.saveReadyModal.classList.remove('hidden');
}

els.closeSaveReadyBtn?.addEventListener('click', closeSaveReadyModal);
els.closeSaveReadyFooterBtn?.addEventListener('click', closeSaveReadyModal);

function closePreviewModal() {
  els.previewModal?.classList.add('hidden');
  if (els.previewBody) els.previewBody.innerHTML = '';
  if (els.previewShareBtn) {
    els.previewShareBtn.onclick = null;
    els.previewShareBtn.classList.add('hidden');
  }
  if (els.previewDownloadBtn) {
    els.previewDownloadBtn.removeAttribute('href');
  }
}

async function openFilePreview(transferId, fileIndex) {
  let prepared;
  try {
    prepared = await transferManager.prepareFileDownload(transferId, fileIndex);
  } catch (err) {
    showToast(err?.message || 'Unable to load file for preview.', 'error');
    return;
  }
  const tx = transferManager.transfers.get(transferId);
  const fileEntry = tx?.files?.[fileIndex];
  if (!prepared || !fileEntry) return;

  const entryWithMime = { ...fileEntry, mime: prepared.mime };
  const kind = getPreviewKind(entryWithMime);
  if (!kind) return;

  closePreviewModal();
  els.previewTitle.textContent = prepared.filename;
  els.previewMeta.textContent = `${formatBytes(prepared.blob.size)} · ${prepared.mime || 'file'}`;
  els.previewDownloadBtn.href = prepared.url;
  els.previewDownloadBtn.download = prepared.filename;

  const shareFile =
    typeof File === 'function' ? new File([prepared.blob], prepared.filename, { type: prepared.mime }) : null;
  if (els.previewShareBtn && shareFile && canShareFiles([shareFile])) {
    els.previewShareBtn.classList.remove('hidden');
    els.previewShareBtn.onclick = () => triggerWebShareSync([shareFile], prepared.filename);
  }

  try {
    if (kind === 'text') {
      const slice = prepared.blob.slice(0, 256 * 1024);
      const text = await slice.text();
      const pre = document.createElement('pre');
      pre.className = 'preview-text';
      pre.textContent =
        prepared.blob.size > 256 * 1024 ? `${text}\n\n… (truncated preview at 256 KB)` : text;
      els.previewBody.appendChild(pre);
    } else if (kind === 'image') {
      const img = document.createElement('img');
      img.className = 'preview-media';
      img.src = prepared.url;
      img.alt = prepared.filename;
      img.onerror = () => {
        showToast('This image format cannot be previewed directly in this browser.', 'warning');
      };
      els.previewBody.appendChild(img);
    } else if (kind === 'video') {
      const vid = document.createElement('video');
      vid.className = 'preview-media';
      vid.controls = true;
      vid.playsInline = true;
      vid.setAttribute('playsinline', '');
      vid.src = prepared.url;
      els.previewBody.appendChild(vid);
    } else if (kind === 'audio') {
      const aud = document.createElement('audio');
      aud.controls = true;
      aud.style.width = '100%';
      aud.src = prepared.url;
      els.previewBody.appendChild(aud);
    } else if (kind === 'pdf') {
      if (isAppleMobileDevice()) {
        const box = document.createElement('div');
        box.className = 'preview-pdf-fallback';
        const note = document.createElement('p');
        note.className = 'muted small-note';
        note.textContent = 'iOS Safari does not render inline PDF blobs reliably. Open directly or use Share / Save File below.';
        const openLink = document.createElement('a');
        openLink.className = 'primary-btn link-btn';
        openLink.href = prepared.url;
        openLink.target = '_blank';
        openLink.rel = 'noopener';
        openLink.textContent = '📄 Open PDF';
        box.appendChild(note);
        box.appendChild(openLink);
        els.previewBody.appendChild(box);
      } else {
        const frame = document.createElement('iframe');
        frame.className = 'preview-iframe';
        frame.src = prepared.url;
        frame.title = prepared.filename;
        els.previewBody.appendChild(frame);
      }
    }
  } catch (err) {
    showToast(err?.message || 'Unable to render preview.', 'error');
    return;
  }

  els.previewModal.classList.remove('hidden');
}

els.closePreviewBtn?.addEventListener('click', closePreviewModal);
els.closePreviewFooterBtn?.addEventListener('click', closePreviewModal);

function scheduleRenderTransfers(list, immediate = false) {
  const hasUrgentState = list.some((t) => t.status !== 'in_progress');
  if (immediate || hasUrgentState) {
    if (renderTransfersTimer) {
      clearTimeout(renderTransfersTimer);
      renderTransfersTimer = null;
    }
    renderTransfers(list);
    return;
  }
  if (!renderTransfersTimer) {
    renderTransfersTimer = setTimeout(() => {
      renderTransfersTimer = null;
      renderTransfers(transferManager.getTransferList());
    }, 120);
  }
}

function statusBadgeHtml(tx) {
  const labels = {
    waiting_accept: 'Waiting for acceptance…',
    pending_confirm: 'Awaiting confirmation',
    in_progress: tx.direction === 'send' ? 'Sending' : 'Receiving',
    paused: 'Paused',
    interrupted: 'Interrupted (Resumable)',
    completed: 'Completed',
    declined: 'Declined',
    cancelled: 'Cancelled',
    error: 'Error',
  };
  const cls =
    tx.status === 'completed'
      ? 'badge-wifi'
      : tx.status === 'in_progress'
        ? 'badge-e2ee'
        : '';
  return `<span class="badge ${cls}">${escapeHtml(labels[tx.status] || tx.status)}</span>`;
}

function renderTransfers(list) {
  const activeCount = list.filter((t) => t.status === 'in_progress' || t.status === 'waiting_accept').length;
  els.activeTxBadge.textContent = String(activeCount);
  els.activeTxBadge.classList.toggle('hidden', activeCount === 0);
  els.mobileTxBadge.textContent = String(activeCount);
  els.mobileTxBadge.classList.toggle('hidden', activeCount === 0);

  if (list.length === 0) {
    els.transfersList.innerHTML = `
      <div class="empty-state">
        <p>No transfers yet</p>
        <span class="muted">Sent and received files appear here with live progress and resume support.</span>
      </div>`;
    return;
  }

  els.transfersList.innerHTML = '';
  for (const tx of list) {
    const pct = tx.totalBytes > 0 ? Math.min(100, Math.round((tx.transferredBytes / tx.totalBytes) * 100)) : 100;
    const session = peerSessions.get(tx.peerId);
    const route = session?.routeLabel ? ` · ${session.routeLabel}` : '';
    const lockTag = tx.hasPassword ? '🔒 ' : '';
    const dirLabel = tx.direction === 'send' ? `To ${tx.peerName}` : `From ${tx.peerName}`;

    const speedText =
      tx.status === 'in_progress' && tx.speedBps > 0
        ? `${formatBytes(tx.speedBps)}/s · ETA ${formatDuration(tx.etaSeconds)}`
        : tx.status === 'completed'
          ? 'Verified & Complete'
          : tx.errorMessage || '';

    const card = document.createElement('div');
    card.className = 'tx-card';
    card.innerHTML = `
      <div class="tx-head">
        <div>
          <div class="tx-title">${lockTag}${escapeHtml(dirLabel)} (${tx.files.length} ${tx.files.length === 1 ? 'file' : 'items'})</div>
          <div class="tx-sub">${formatBytes(tx.transferredBytes)} / ${formatBytes(tx.totalBytes)}${escapeHtml(route)}</div>
        </div>
        ${statusBadgeHtml(tx)}
      </div>
      <div class="progress-track">
        <div class="progress-fill" style="width:${pct}%"></div>
      </div>
      <div class="tx-stats">
        <span>${pct}%</span>
        <span>${escapeHtml(speedText)}</span>
      </div>
    `;

    const actions = document.createElement('div');
    actions.className = 'tx-actions';

    if (tx.status === 'in_progress' || tx.status === 'paused') {
      const pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.className = 'secondary-btn small';
      pauseBtn.textContent = tx.paused ? '▶ Resume' : '⏸ Pause';
      pauseBtn.addEventListener('click', () => transferManager.togglePause(tx.transferId));
      actions.appendChild(pauseBtn);
    }

    if (tx.status === 'interrupted') {
      const resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'primary-btn small';
      resumeBtn.textContent = '↻ Resume Transfer';
      resumeBtn.addEventListener('click', async () => {
        try {
          const peer = visiblePeers.find((p) => p.peerId === tx.peerId);
          if (peer && !peerSessions.get(tx.peerId)?.isReady()) {
            getOrCreatePeerSession(peer, true);
            showToast('Reconnecting P2P tunnel… tap Resume again once connected.', 'info');
            return;
          }
          let pwd = '';
          if (tx.hasPassword && !tx.transferKey) {
            pwd = window.prompt('Enter the transfer password to resume:') || '';
            if (!pwd) return;
          }
          await transferManager.requestResume(tx.transferId, null, pwd);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
      actions.appendChild(resumeBtn);
    }

    if (tx.status === 'in_progress' || tx.status === 'paused' || tx.status === 'waiting_accept') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'danger-btn small';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => transferManager.cancelTransfer(tx.transferId));
      actions.appendChild(cancelBtn);
    }

    const triggerSingleFileSave = async (fileIndex, btn, idleLabel, busyLabel = 'Preparing…') => {
      btn.disabled = true;
      btn.textContent = busyLabel;
      try {
        const prepared = await transferManager.downloadFile(tx.transferId, fileIndex);
        if (isAppleMobileDevice()) {
          const shareFile =
            typeof File === 'function' ? new File([prepared.blob], prepared.filename, { type: prepared.mime }) : null;
          openSaveReadyModal({
            title: 'Save File',
            info: `${prepared.filename} (${formatBytes(prepared.blob.size)}) is ready. Tap Download or Save to Files.`,
            url: prepared.url,
            filename: prepared.filename,
            shareFiles: shareFile ? [shareFile] : null,
          });
        }
      } catch (err) {
        showToast(err?.message || 'Unable to save file.', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = idleLabel;
      }
    };

    if (tx.direction === 'receive' && tx.status === 'completed') {
      if (tx.files.length === 1) {
        if (getPreviewKind(tx.files[0])) {
          const prevBtn = document.createElement('button');
          prevBtn.type = 'button';
          prevBtn.className = 'secondary-btn small';
          prevBtn.textContent = '👁 Preview';
          prevBtn.addEventListener('click', () => openFilePreview(tx.transferId, 0));
          actions.appendChild(prevBtn);
        }
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'primary-btn small';
        dlBtn.textContent = '⬇ Save File';
        dlBtn.addEventListener('click', () => triggerSingleFileSave(0, dlBtn, '⬇ Save File'));
        actions.appendChild(dlBtn);
      } else {
        const zipBtn = document.createElement('button');
        zipBtn.type = 'button';
        zipBtn.className = 'primary-btn small';
        zipBtn.textContent = '⬇ Download All (.zip)';
        zipBtn.addEventListener('click', async () => {
          zipBtn.disabled = true;
          zipBtn.textContent = 'Building ZIP…';
          try {
            const prepared = await transferManager.downloadAllAsZip(tx.transferId);
            if (isAppleMobileDevice()) {
              const zipFile =
                typeof File === 'function'
                  ? new File([prepared.blob], prepared.filename, { type: 'application/zip' })
                  : null;
              openSaveReadyModal({
                title: 'Save ZIP Archive',
                info: `${prepared.filename} (${formatBytes(prepared.blob.size)}) is ready. Tap Download or Save to Files.`,
                url: prepared.url,
                filename: prepared.filename,
                shareFiles: zipFile ? [zipFile] : null,
              });
            }
          } catch (err) {
            showToast(err?.message || 'Failed to build ZIP archive.', 'error');
          } finally {
            zipBtn.disabled = false;
            zipBtn.textContent = '⬇ Download All (.zip)';
          }
        });
        actions.appendChild(zipBtn);

        if (typeof navigator.share === 'function' && typeof navigator.canShare === 'function') {
          const shareAllBtn = document.createElement('button');
          shareAllBtn.type = 'button';
          shareAllBtn.className = 'secondary-btn small';
          shareAllBtn.textContent = '📤 Share / Save All';
          shareAllBtn.addEventListener('click', async () => {
            shareAllBtn.disabled = true;
            shareAllBtn.textContent = 'Preparing…';
            try {
              const files = await transferManager.prepareShareFiles(tx.transferId);
              if (!canShareFiles(files)) {
                showToast('This browser cannot share all files directly — use Download All (.zip) or individual Save.', 'warning');
                return;
              }
              openSaveReadyModal({
                title: 'Save All Files',
                info: `${files.length} file(s) ready. Tap "Save to Files / Share" to save via your device's Share Sheet.`,
                shareFiles: files,
              });
            } catch (err) {
              showToast(err?.message || 'Unable to prepare files for sharing.', 'error');
            } finally {
              shareAllBtn.disabled = false;
              shareAllBtn.textContent = '📤 Share / Save All';
            }
          });
          actions.appendChild(shareAllBtn);
        }
      }
    }

    if (tx.status === 'completed' || tx.status === 'cancelled' || tx.status === 'declined' || tx.status === 'interrupted') {
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'ghost-btn small';
      clearBtn.textContent = 'Remove';
      clearBtn.addEventListener('click', async () => {
        await transferManager.cleanupTransfer(tx.transferId);
      });
      actions.appendChild(clearBtn);
    }

    if (actions.children.length > 0) {
      card.appendChild(actions);
    }

    if (tx.direction === 'receive' && tx.status === 'completed' && tx.files.length > 1) {
      const ul = document.createElement('ul');
      ul.className = 'tx-files-mini';
      for (const f of tx.files.slice(0, 200)) {
        const li = document.createElement('li');
        li.innerHTML = `<span class="staged-path">${escapeHtml(f.relativePath)}</span>`;
        if (getPreviewKind(f)) {
          const previewOne = document.createElement('button');
          previewOne.type = 'button';
          previewOne.className = 'ghost-btn small';
          previewOne.textContent = 'Preview';
          previewOne.addEventListener('click', () => openFilePreview(tx.transferId, f.index));
          li.appendChild(previewOne);
        }
        const saveOne = document.createElement('button');
        saveOne.type = 'button';
        saveOne.className = 'ghost-btn small';
        saveOne.textContent = 'Save';
        saveOne.addEventListener('click', () => triggerSingleFileSave(f.index, saveOne, 'Save', '…'));
        li.appendChild(saveOne);
        ul.appendChild(li);
      }
      card.appendChild(ul);
    }

    els.transfersList.appendChild(card);
  }
}

// --- Incoming Transfer Pop-up ---

function openIncomingOfferModal(offer) {
  activeOfferHandler = offer;
  const { transfer, session } = offer;

  els.incomingSecurityPill.textContent = `🔐 ${session.e2eeSession?.label || 'E2EE'}`;
  els.incomingSenderLine.textContent = `From ${transfer.peerName} (${session.e2eeSession?.fingerprint || ''})`;
  els.incomingSummaryCount.textContent = `${transfer.files.length} ${transfer.files.length === 1 ? 'file' : 'items'}`;
  els.incomingSummarySize.textContent = formatBytes(transfer.totalBytes);

  els.incomingFileList.innerHTML = transfer.files
    .slice(0, 50)
    .map(
      (f) => `
      <li>
        <span class="staged-path">${escapeHtml(f.relativePath)}</span>
        <span class="muted">${formatBytes(f.size)}</span>
      </li>`
    )
    .join('');

  els.incomingPasswordError.classList.add('hidden');
  els.incomingPasswordInput.value = '';
  els.incomingPasswordBox.classList.toggle('hidden', !transfer.hasPassword);
  els.acceptDirTransferBtn.classList.toggle('hidden', !canPickDirectory());

  els.incomingModal.classList.remove('hidden');
  triggerAlertFeedback('offer');
}

async function handleAcceptOffer(useDirectoryPicker) {
  if (!activeOfferHandler) return;
  const { transfer, verifyPassword, accept } = activeOfferHandler;

  if (transfer.hasPassword) {
    const pwd = els.incomingPasswordInput.value;
    const ok = await verifyPassword(pwd);
    if (!ok) {
      els.incomingPasswordError.classList.remove('hidden');
      els.incomingPasswordInput.focus();
      return;
    }
  }

  let dirHandle = null;
  if (useDirectoryPicker && canPickDirectory()) {
    try {
      dirHandle = await globalThis.showDirectoryPicker({ mode: 'readwrite' });
    } catch {
      return; // User cancelled folder picker
    }
  }

  els.incomingModal.classList.add('hidden');
  activeOfferHandler = null;
  await accept({ targetDirHandle: dirHandle });
  if (window.innerWidth < 860) switchMobileTab('transfers');
}

els.acceptTransferBtn.addEventListener('click', () => handleAcceptOffer(false));
els.acceptDirTransferBtn.addEventListener('click', () => handleAcceptOffer(true));
els.declineTransferBtn.addEventListener('click', async () => {
  if (activeOfferHandler) {
    await activeOfferHandler.decline();
    activeOfferHandler = null;
  }
  els.incomingModal.classList.add('hidden');
});

// --- File & Folder Staging Events ---

function appendStagedFiles(items) {
  if (!items || items.length === 0) return;
  stagedFiles = stagedFiles.concat(items);
  renderStagedFiles();
}

async function openModernFilePicker() {
  if (typeof globalThis.showOpenFilePicker === 'function') {
    try {
      const handles = await globalThis.showOpenFilePicker({ multiple: true });
      const items = await extractFileHandles(handles);
      appendStagedFiles(items);
      return true;
    } catch (err) {
      if (err?.name === 'AbortError') return true;
      // Fall back to <input type="file"> if blocked in current context
    }
  }
  return false;
}

els.selectAllPeersBtn?.addEventListener('click', () => {
  if (visiblePeers.length === 0) return;
  const allSelected = visiblePeers.every((p) => selectedPeerIds.has(p.peerId));
  selectedPeerIds.clear();
  if (allSelected) {
    selectedPeerIds.add(visiblePeers[0].peerId);
  } else {
    for (const p of visiblePeers) {
      selectedPeerIds.add(p.peerId);
      getOrCreatePeerSession(p, true);
    }
  }
  renderPeers();
  updateSendButton();
});

els.pickFilesBtn.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (typeof globalThis.showOpenFilePicker === 'function') {
    e.preventDefault();
    const handled = await openModernFilePicker();
    if (!handled) els.fileInput.click();
  }
});

els.pickFolderBtn.addEventListener('click', async (e) => {
  e.stopPropagation();

  // Prefer File System Access API when available (cleaner UX & nested folders)
  if (typeof globalThis.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await globalThis.showDirectoryPicker({ mode: 'read' });
      const items = await extractDirectoryHandle(dirHandle);
      if (items.length === 0) {
        showToast('Selected folder is empty.', 'warning');
        return;
      }
      appendStagedFiles(items);
      showToast(`Added ${items.length} file(s) from "${dirHandle.name}".`, 'success');
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
      // Fall through to <input webkitdirectory> if blocked or unsupported in current context
    }
  }

  if ('webkitdirectory' in els.folderInput) {
    els.folderInput.click();
  } else {
    showToast('Folder selection is not supported by this mobile browser. Select multiple files or zip the folder first.', 'warning');
  }
});

els.dropzone.addEventListener('click', async (e) => {
  if (e.target.closest('.dropzone-actions')) return;
  const handled = await openModernFilePicker();
  if (!handled) els.fileInput.click();
});

els.fileInput.addEventListener('change', () => {
  const items = normalizeSelectedFiles(els.fileInput.files);
  els.fileInput.value = '';
  appendStagedFiles(items);
});

els.folderInput.addEventListener('change', () => {
  const items = normalizeSelectedFiles(els.folderInput.files);
  els.folderInput.value = '';
  if (items.length === 0) {
    showToast('No files found in the selected folder.', 'warning');
    return;
  }
  appendStagedFiles(items);
  showToast(`Added ${items.length} file(s) from folder.`, 'success');
});

els.dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.dropzone.classList.add('drag-over');
});

els.dropzone.addEventListener('dragleave', () => {
  els.dropzone.classList.remove('drag-over');
});

els.dropzone.addEventListener('drop', async (e) => {
  e.preventDefault();
  els.dropzone.classList.remove('drag-over');
  const extracted = await extractDroppedFiles(e.dataTransfer);
  appendStagedFiles(extracted);
});

els.clearStagedBtn.addEventListener('click', () => {
  stagedFiles = [];
  renderStagedFiles();
});

els.usePasswordCheck.addEventListener('change', () => {
  els.passwordWrap.classList.toggle('hidden', !els.usePasswordCheck.checked);
  if (els.usePasswordCheck.checked) els.transferPasswordInput.focus();
});

els.togglePwdVisBtn.addEventListener('click', () => {
  const isPwd = els.transferPasswordInput.type === 'password';
  els.transferPasswordInput.type = isPwd ? 'text' : 'password';
  els.togglePwdVisBtn.textContent = isPwd ? 'Hide' : 'Show';
});

async function waitForSessionReady(session, timeoutMs = 15_000) {
  if (session.isReady()) return;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (session.isReady()) return;
    if (session.connectionState === 'failed' || session.destroyed) {
      throw new Error('Direct P2P connection failed (strict NAT/firewall). Configure an external TURN_URL if needed.');
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Direct P2P connection timed out. Check network/firewall or configure an external TURN_URL.');
}

els.sendTransferBtn.addEventListener('click', async () => {
  const targets = getSelectedPeers();
  if (targets.length === 0 || stagedFiles.length === 0) return;

  const password = els.usePasswordCheck.checked ? els.transferPasswordInput.value : '';
  if (els.usePasswordCheck.checked && !password) {
    showToast('Enter a transfer password or uncheck password protection.', 'warning');
    els.transferPasswordInput.focus();
    return;
  }

  els.sendTransferBtn.disabled = true;
  els.sendTransferBtn.textContent = 'Connecting P2P…';

  const filesToSend = stagedFiles;
  let sentCount = 0;

  try {
    const results = await Promise.allSettled(
      targets.map(async (target) => {
        const session = getOrCreatePeerSession(target, true);
        await waitForSessionReady(session);
        await transferManager.startOutgoingTransfer({
          peerId: target.peerId,
          peerName: target.deviceName,
          stagedFiles: filesToSend,
          password,
        });
        sentCount++;
      })
    );

    const firstFailure = results.find((r) => r.status === 'rejected');
    if (sentCount > 0) {
      stagedFiles = [];
      renderStagedFiles();
      showToast(`Transfer offer sent to ${sentCount} device(s).`, 'info');
      if (window.innerWidth < 860) switchMobileTab('transfers');
    }
    if (firstFailure) {
      showToast(firstFailure.reason?.message || 'One or more peers failed to connect.', 'error');
    }
  } finally {
    updateSendButton();
  }
});

// --- Pairing, QR Scanner, LAN Modal, Diagnostics & Rename Modal ---

els.refreshPairCodeBtn.addEventListener('click', () => sendWs('create-pair-code'));

els.copyPairLinkBtn.addEventListener('click', async () => {
  if (!localPairCode) return;
  const url = `${location.origin}/?pair=${encodeURIComponent(localPairCode)}`;
  const ok = await copyTextToClipboard(url);
  showToast(ok ? 'Pairing link copied!' : `Share code: ${localPairCode}`, ok ? 'success' : 'info');
});

async function sendClipboardFromUi(textToSend) {
  const targets = getSelectedPeers();
  if (targets.length === 0) {
    showToast('Pair and select a device first.', 'warning');
    return;
  }
  const cleanText = String(textToSend || '');
  if (!cleanText.trim()) {
    showToast('Enter or paste text to send.', 'warning');
    els.clipboardInput.focus();
    return;
  }

  els.sendClipboardBtn.disabled = true;
  els.pasteSendClipboardBtn.disabled = true;
  try {
    let sentCount = 0;
    const results = await Promise.allSettled(
      targets.map(async (target) => {
        const session = getOrCreatePeerSession(target, true);
        await waitForSessionReady(session);
        const sentItem = await transferManager.sendClipboard({
          peerId: target.peerId,
          text: cleanText,
        });
        addClipboardHistory(sentItem);
        sentCount++;
      })
    );

    const firstFailure = results.find((r) => r.status === 'rejected');
    if (sentCount > 0) {
      els.clipboardInput.value = '';
      showToast(`Clipboard sent to ${sentCount} device(s)!`, 'success');
    }
    if (firstFailure) {
      showToast(firstFailure.reason?.message || 'Failed to send clipboard to a device.', 'error');
    }
  } finally {
    updateClipboardControls();
  }
}

async function renderDiagnostics() {
  if (!els.diagBody) return;
  const storageMode = await storage.getStorageMode();
  const wsStateMap = ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'];
  const wsState = ws ? wsStateMap[ws.readyState] || 'UNKNOWN' : 'NONE';
  const iceUrls = (serverConfig.iceServers || [])
    .flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]))
    .filter(Boolean);

  let html = `
    <div class="diag-section">
      <h4>Environment &amp; Capabilities</h4>
      <div class="diag-row"><span>Secure Context</span><span>${window.isSecureContext ? 'Yes (HTTPS / localhost)' : 'No (HTTP LAN)'}</span></div>
      <div class="diag-row"><span>Encryption</span><span>${hasWebCrypto() ? 'WebCrypto AES-256-GCM + ECDH' : 'DTLS + HMAC Fallback'}</span></div>
      <div class="diag-row"><span>Storage Backend</span><span>${escapeHtml(storageMode)}</span></div>
      <div class="diag-row"><span>Signaling WS</span><span>${escapeHtml(wsState)}</span></div>
      <div class="diag-row"><span>TURN Configured</span><span>${serverConfig.hasTurn ? 'Yes' : 'No (Free STUN only)'}</span></div>
      <div class="diag-row"><span>ICE Servers</span><span>${escapeHtml(iceUrls.join(', ') || 'Default STUN')}</span></div>
    </div>
  `;

  if (peerSessions.size === 0) {
    html += `<div class="diag-section"><h4>Peer Sessions</h4><div class="muted">No active P2P sessions.</div></div>`;
  } else {
    for (const session of peerSessions.values()) {
      const d = await session.getDiagnostics();
      html += `
        <div class="diag-section">
          <h4>${escapeHtml(d.deviceName)}</h4>
          <div class="diag-row"><span>Route</span><span>${escapeHtml(d.routeLabel)}</span></div>
          <div class="diag-row"><span>Connection / ICE</span><span>${escapeHtml(d.connectionState)} / ${escapeHtml(d.iceConnectionState)}</span></div>
          <div class="diag-row"><span>ICE Gathering</span><span>${escapeHtml(d.iceGatheringState)}</span></div>
          <div class="diag-row"><span>E2EE Cipher</span><span>${escapeHtml(d.e2eeMode)}</span></div>
          <div class="diag-row"><span>Chunk / SCTP Max</span><span>${formatBytes(d.chunkSize)} / ${d.maxMessageSize ? formatBytes(d.maxMessageSize) : 'n/a'}</span></div>
          <div class="diag-row"><span>Local Candidate</span><span>${escapeHtml(d.localCandidate || 'pending')}</span></div>
          <div class="diag-row"><span>Remote Candidate</span><span>${escapeHtml(d.remoteCandidate || 'pending')}</span></div>
        </div>
      `;
    }
  }
  els.diagBody.innerHTML = html;
}

els.diagnosticsBtn?.addEventListener('click', async () => {
  els.diagnosticsModal.classList.remove('hidden');
  await renderDiagnostics();
});
els.refreshDiagBtn?.addEventListener('click', renderDiagnostics);
els.closeDiagBtn?.addEventListener('click', () => els.diagnosticsModal.classList.add('hidden'));
els.closeDiagFooterBtn?.addEventListener('click', () => els.diagnosticsModal.classList.add('hidden'));

els.clipboardInput.addEventListener('input', updateClipboardControls);
els.clipboardInput.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    sendClipboardFromUi(els.clipboardInput.value);
  }
});

els.sendClipboardBtn.addEventListener('click', () => {
  sendClipboardFromUi(els.clipboardInput.value);
});

els.pasteSendClipboardBtn.addEventListener('click', async () => {
  let clipText = '';
  if (navigator.clipboard?.readText) {
    try {
      // Must read clipboard directly inside click gesture before any P2P await
      clipText = await navigator.clipboard.readText();
      if (clipText) {
        els.clipboardInput.value = clipText;
        updateClipboardControls();
      }
    } catch {
      // Permission denied or unsupported in HTTP context
    }
  }
  const textToSend = clipText || els.clipboardInput.value;
  if (!textToSend.trim()) {
    showToast('Clipboard read blocked or empty — paste into the box and tap Send.', 'info');
    els.clipboardInput.focus();
    return;
  }
  await sendClipboardFromUi(textToSend);
});

els.clearClipboardBtn.addEventListener('click', () => {
  clipboardHistory = [];
  renderClipboardList();
});

els.joinPairForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = els.pairCodeInput.value.trim();
  const code = extractPairCodeFromQr(raw);
  if (!code) {
    showToast('Enter a valid pairing code or pairing link.', 'warning');
    els.pairCodeInput.focus();
    return;
  }
  startPairingWithCode(code);
  els.pairCodeInput.value = '';
});

const qrScanner = new QrCameraScanner({
  videoEl: els.scannerVideo,
  onCodeDetected: (code) => {
    els.scannerModal.classList.add('hidden');
    startPairingWithCode(code);
    showToast(`Scanned code ${code} — pairing…`, 'info');
  },
  onError: () => {},
});

els.scanQrBtn.addEventListener('click', async () => {
  els.scannerModal.classList.remove('hidden');
  els.scannerStatusText.textContent = 'Starting camera…';
  try {
    await qrScanner.start();
    els.scannerStatusText.textContent = 'Point your camera at the partner device’s QR code.';
  } catch (err) {
    els.scannerStatusText.textContent = err.message;
  }
});

els.closeScannerBtn.addEventListener('click', () => {
  qrScanner.stop();
  els.scannerModal.classList.add('hidden');
});

function renderLanModalUrls(urls, activeUrl) {
  els.lanQrWrap.innerHTML = `<img src="/api/qr?text=${encodeURIComponent(activeUrl)}" alt="Wi-Fi URL QR" />`;
  els.lanUrlList.innerHTML = '';

  for (const url of urls) {
    const li = document.createElement('li');
    li.className = url === activeUrl ? 'lan-url-item active' : 'lan-url-item';

    const linkBtn = document.createElement('button');
    linkBtn.type = 'button';
    linkBtn.className = 'lan-url-text';
    linkBtn.textContent = url;
    linkBtn.title = 'Show QR for this URL';
    linkBtn.addEventListener('click', () => renderLanModalUrls(urls, url));

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'ghost-btn small';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      const ok = await copyTextToClipboard(url);
      showToast(ok ? 'Wi-Fi URL copied!' : 'Copy failed — select URL manually.', ok ? 'success' : 'warning');
    });

    li.appendChild(linkBtn);
    li.appendChild(copyBtn);
    els.lanUrlList.appendChild(li);
  }
}

els.lanShareBtn.addEventListener('click', async () => {
  els.lanModal.classList.remove('hidden');
  await refreshServerConfig();
  const urls = serverConfig.lanUrls?.length ? serverConfig.lanUrls : [location.origin];
  renderLanModalUrls(urls, urls[0]);
});

els.closeLanBtn.addEventListener('click', () => els.lanModal.classList.add('hidden'));

els.deviceNameBtn.addEventListener('click', () => {
  els.renameInput.value = localDeviceName;
  els.renameModal.classList.remove('hidden');
  els.renameInput.focus();
});

const closeRename = () => els.renameModal.classList.add('hidden');
els.closeRenameBtn.addEventListener('click', closeRename);
els.cancelRenameBtn.addEventListener('click', closeRename);

els.renameForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const next = els.renameInput.value.trim().slice(0, 36);
  if (!next) return;
  localDeviceName = next;
  localStorage.setItem(STORAGE_KEYS.deviceName, next);
  renderMyIdentity();
  sendWs('update-profile', { deviceName: localDeviceName, deviceType: deviceMeta.type });
  closeRename();
  showToast('Device name updated.', 'success');
});

// Pick up files shared via Android OS Share Target
async function pickupSharedTargetFiles() {
  const params = new URLSearchParams(window.location.search);
  if (params.get('shared') !== '1' || !('caches' in window)) return;
  try {
    const cache = await caches.open('beamdrop-shared-v1');
    const manifestRes = await cache.match('/__shared_manifest__');
    if (!manifestRes) return;
    const meta = await manifestRes.json();
    const incoming = [];
    for (const entry of meta) {
      const res = await cache.match(entry.key);
      if (!res) continue;
      const blob = await res.blob();
      const file = new File([blob], entry.name, { type: entry.type });
      incoming.push({ file, relativePath: entry.name });
      await cache.delete(entry.key);
    }
    await cache.delete('/__shared_manifest__');
    if (incoming.length > 0) {
      appendStagedFiles(incoming);
      showToast(`Loaded ${incoming.length} shared file(s). Select a device to send.`, 'success');
    }
  } catch {
    // Ignore share cache errors
  } finally {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('shared');
    history.replaceState({}, '', cleanUrl.toString());
  }
}

function pingSignaling(timeoutMs = 2000) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    pongWaiters.push(finish);
    sendWs('ping');
  });
}

async function refreshServerConfig() {
  try {
    const res = await fetch('/api/config', { cache: 'no-store' });
    if (res.ok) {
      serverConfig = await res.json();
    }
  } catch {
    // Keep existing config
  }
}

function handleNetworkChange(reason) {
  if (networkChangeTimer) {
    clearTimeout(networkChangeTimer);
  }
  networkChangeTimer = setTimeout(async () => {
    networkChangeTimer = null;

    if (!navigator.onLine) {
      setSignalingBadge('offline', 'Offline · Waiting for network');
      return;
    }

    refreshServerConfig();
    const alive = await pingSignaling(2000);

    if (!alive) {
      pendingNetworkRecovery = true;
      reconnectDelay = 1000;
      if (peerSessions.size > 0) {
        showToast('Network change detected — reconnecting P2P…', 'info');
      }
      connectSignaling();
      return;
    }

    if (reason === 'online' || reason === 'connection-change') {
      if (peerSessions.size > 0) {
        showToast('Network switched — refreshing P2P route…', 'info');
      }
      for (const session of peerSessions.values()) {
        session.onNetworkChanged();
      }
    } else if (reason === 'visibility') {
      for (const session of peerSessions.values()) {
        session.recoverIfStalled();
      }
    }
  }, 250);
}

window.addEventListener('online', () => handleNetworkChange('online'));
window.addEventListener('offline', () => {
  setSignalingBadge('offline', 'Offline · Waiting for network');
  showToast('Network connection lost. Waiting to reconnect…', 'warning');
});

const netInfo = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
if (netInfo && typeof netInfo.addEventListener === 'function') {
  netInfo.addEventListener('change', () => handleNetworkChange('connection-change'));
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    handleNetworkChange('visibility');
  }
});

// Periodic liveness probe catches silent Wi-Fi switches on browsers without NetworkInformation API
setInterval(async () => {
  if (document.visibilityState !== 'visible' || !navigator.onLine) return;
  if (!ws || ws.readyState === WebSocket.CONNECTING) return;
  const alive = await pingSignaling(2500);
  if (!alive) {
    pendingNetworkRecovery = true;
    reconnectDelay = 1000;
    connectSignaling();
  }
}, 15_000);

// --- Boot ---

async function boot() {
  renderMyIdentity();
  replenishPrewarmedIdentity();
  await refreshServerConfig();
  await transferManager.init();
  await pickupSharedTargetFiles();
  connectSignaling();
}

boot();
