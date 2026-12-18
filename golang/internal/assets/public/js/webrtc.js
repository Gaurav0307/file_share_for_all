// Pure WebRTC P2P Peer Connection Manager
// Serialized ICE candidate queueing, pre-negotiated DataChannels, ECDH key exchange,
// high-BDP backpressure control, and zero server-bandwidth file transfer.

const HIGH_WATER_MARK = 8 * 1024 * 1024; // 8 MB keeps high-RTT internet pipes saturated
const LOW_WATER_THRESHOLD = 2 * 1024 * 1024; // 2 MB refilling threshold
const DEFAULT_CHUNK_SIZE = 64 * 1024;
const LARGE_CHUNK_SIZE = 192 * 1024; // Safely under 256 KB SCTP maxMessageSize
const ICE_WATCHDOG_MS = 6000;

export class PeerSession {
  constructor({
    localPeerId,
    remotePeer,
    iceServers,
    cryptoEngine,
    prewarmedIdentity = null,
    sendSignal,
    onStateChange,
    onControlMessage,
    onBinaryChunk,
    onRouteUpdate,
  }) {
    this.localPeerId = localPeerId;
    this.remotePeer = remotePeer;
    this.iceServers = iceServers;
    this.crypto = cryptoEngine;
    this.prewarmedIdentity = prewarmedIdentity;
    this.sendSignal = sendSignal;
    this.onStateChange = onStateChange;
    this.onControlMessage = onControlMessage;
    this.onBinaryChunk = onBinaryChunk;
    this.onRouteUpdate = onRouteUpdate;

    // Deterministic polite/impolite assignment avoids offer glare
    this.polite = localPeerId < remotePeer.peerId;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;

    this.pc = null;
    this.controlChannel = null;
    this.dataChannel = null;
    this.localIdentity = null;
    this.e2eeSession = null;
    this.routeLabel = 'Signaling…';
    this.connectionState = 'new';
    this.statsTimer = null;
    this.iceWatchdogTimer = null;
    this.disconnectedTimer = null;
    this.politeRestartTimer = null;
    this.destroyed = false;
    this.iceRestarted = false;
    this.pendingControlQueue = [];
    this.pendingIceCandidates = [];
    this._startPromise = null;
    this._signalQueue = Promise.resolve();
    this._controlQueue = Promise.resolve();
  }

  async start(initiateOffer = false) {
    if (this.destroyed) return;
    if (!this._startPromise) {
      this._startPromise = this._initConnection();
    }
    await this._startPromise;

    if (initiateOffer && !this.makingOffer && this.pc?.signalingState === 'stable' && !this.pc?.localDescription) {
      await this._makeOffer();
    }
  }

  async _initConnection() {
    this.localIdentity = this.prewarmedIdentity || (await this.crypto.createHandshakeIdentity());
    this.prewarmedIdentity = null;
    if (this.destroyed) return;

    this.pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 4,
      bundlePolicy: 'max-bundle',
    });

    // Symmetric pre-negotiated channels avoid asymmetric ondatachannel races
    this.controlChannel = this.pc.createDataChannel('control', {
      negotiated: true,
      id: 0,
      ordered: true,
    });
    // Reliable + unordered avoids SCTP head-of-line blocking over lossy internet links
    this.dataChannel = this.pc.createDataChannel('data', {
      negotiated: true,
      id: 1,
      ordered: false,
    });
    this.dataChannel.binaryType = 'arraybuffer';
    this.dataChannel.bufferedAmountLowThreshold = LOW_WATER_THRESHOLD;

    this._bindDataChannels();
    this._bindPeerConnection();
  }

  _startIceWatchdog() {
    this._clearIceWatchdog();
    this.iceWatchdogTimer = setTimeout(() => {
      this.iceWatchdogTimer = null;
      if (this.destroyed || this.isReady() || this.iceRestarted) return;
      this.iceRestarted = true;
      this.routeLabel = 'Retrying P2P (ICE)…';
      this.onStateChange?.(this);
      this.pc?.restartIce?.();
      if (!this.polite) {
        this._makeOffer();
      }
    }, ICE_WATCHDOG_MS);
  }

  _clearIceWatchdog() {
    if (this.iceWatchdogTimer) {
      clearTimeout(this.iceWatchdogTimer);
      this.iceWatchdogTimer = null;
    }
  }

  _clearDisconnectedTimer() {
    if (this.disconnectedTimer) {
      clearTimeout(this.disconnectedTimer);
      this.disconnectedTimer = null;
    }
    if (this.politeRestartTimer) {
      clearTimeout(this.politeRestartTimer);
      this.politeRestartTimer = null;
    }
  }

  onNetworkChanged() {
    if (this.destroyed || !this.pc) return;
    this._clearDisconnectedTimer();
    this.iceRestarted = false;
    this.routeLabel = 'Network changed · Reconnecting…';
    this.onStateChange?.(this);
    this.pc.restartIce?.();
    if (!this.polite) {
      this._makeOffer();
    } else {
      // Polite peer gives the impolite peer 600ms to send an ICE-restart offer first
      this.politeRestartTimer = setTimeout(() => {
        this.politeRestartTimer = null;
        if (!this.destroyed && this.pc && this.pc.signalingState === 'stable' && !this.makingOffer) {
          this._makeOffer();
        }
      }, 600);
    }
  }

  recoverIfStalled() {
    if (this.destroyed || !this.pc || this.isReady()) return;
    const ice = this.pc.iceConnectionState;
    if (ice === 'disconnected' || ice === 'failed' || ice === 'checking') {
      this.onNetworkChanged();
    }
  }

  _bindPeerConnection() {
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) {
        this.sendSignal(this.remotePeer.peerId, { candidate });
      }
    };

    this.pc.onconnectionstatechange = () => {
      if (!this.pc) return;
      this.connectionState = this.pc.connectionState;
      if (this.connectionState === 'connected') {
        this.iceRestarted = false;
        this._clearIceWatchdog();
        if (!this.e2eeSession && this.controlChannel?.readyState === 'open') {
          this._sendKeyExchange();
        }
        this.inspectRoute();
        this._startStatsPolling();
      } else if (this.connectionState === 'failed') {
        this._clearIceWatchdog();
        this._stopStatsPolling();
        this.routeLabel = 'NAT / Firewall Blocked';
      } else if (this.connectionState === 'disconnected' || this.connectionState === 'closed') {
        this._stopStatsPolling();
      }
      this.onStateChange?.(this);
    };

    this.pc.oniceconnectionstatechange = () => {
      if (!this.pc) return;
      const ice = this.pc.iceConnectionState;
      if (ice === 'checking') {
        this._clearDisconnectedTimer();
        if (!this.isReady() && !this.iceRestarted) {
          this.routeLabel = 'Punching NAT (ICE)…';
          this.onStateChange?.(this);
        }
        this._startIceWatchdog();
      } else if (ice === 'connected' || ice === 'completed') {
        this._clearDisconnectedTimer();
        this._clearIceWatchdog();
        this.inspectRoute();
      } else if (ice === 'disconnected') {
        this._clearIceWatchdog();
        this.routeLabel = 'Network interrupted · Recovering…';
        this.onStateChange?.(this);
        if (!this.disconnectedTimer) {
          this.disconnectedTimer = setTimeout(() => {
            this.disconnectedTimer = null;
            if (!this.destroyed && this.pc?.iceConnectionState === 'disconnected') {
              this.onNetworkChanged();
            }
          }, 1500);
        }
      } else if (ice === 'failed') {
        if (!this.iceRestarted) {
          this.iceRestarted = true;
          this.routeLabel = 'Retrying P2P (ICE)…';
          this.onStateChange?.(this);
          this.pc.restartIce?.();
          if (!this.polite) {
            this._makeOffer();
          }
        } else {
          this._clearIceWatchdog();
          this.routeLabel = 'NAT / Firewall Blocked';
          this.onStateChange?.(this);
        }
      }
    };
  }

  async _makeOffer() {
    if (!this.pc || this.destroyed) return;
    try {
      this.makingOffer = true;
      await this.pc.setLocalDescription();
      this.sendSignal(this.remotePeer.peerId, {
        description: this.pc.localDescription,
      });
    } catch (err) {
      console.warn('Offer creation error:', err);
    } finally {
      this.makingOffer = false;
    }
  }

  _sendKeyExchange() {
    if (!this.controlChannel || this.controlChannel.readyState !== 'open' || !this.localIdentity) return;
    this.controlChannel.send(
      JSON.stringify({
        type: 'key-exchange',
        hasSubtle: this.localIdentity.hasSubtle,
        publicKeyB64: this.localIdentity.publicKeyB64,
      })
    );
  }

  _bindDataChannels() {
    this.controlChannel.onopen = () => {
      this._sendKeyExchange();
      this.onStateChange?.(this);
    };

    this.controlChannel.onclose = () => {
      this.onStateChange?.(this);
    };

    this.dataChannel.onopen = () => {
      this.inspectRoute();
      this.onStateChange?.(this);
    };

    this.dataChannel.onclose = () => {
      this.onStateChange?.(this);
    };

    this.controlChannel.onmessage = (event) => {
      this._controlQueue = this._controlQueue
        .then(async () => {
          let msg;
          try {
            msg = JSON.parse(event.data);
          } catch {
            return;
          }

          if (msg.type === 'key-exchange') {
            this.e2eeSession = await this.crypto.derivePeerSession(
              this.localIdentity,
              { hasSubtle: Boolean(msg.hasSubtle), publicKeyB64: msg.publicKeyB64 },
              this.localPeerId,
              this.remotePeer.peerId
            );
            this.onStateChange?.(this);
            await this._flushPendingControl();
            return;
          }

          if (msg.type === 'e2ee-control' && this.e2eeSession) {
            try {
              const decrypted = await this.crypto.decryptBytes(
                this.e2eeSession.sessionKey,
                this.e2eeSession.mode,
                Uint8Array.from(atob(msg.iv), (c) => c.charCodeAt(0)),
                Uint8Array.from(atob(msg.cipher), (c) => c.charCodeAt(0))
              );
              const inner = JSON.parse(new TextDecoder().decode(decrypted));
              await this.onControlMessage?.(this, inner);
            } catch (err) {
              console.error('Failed to decrypt control message:', err);
            }
            return;
          }

          await this.onControlMessage?.(this, msg);
        })
        .catch((err) => console.warn('Control channel handler error:', err));
    };

    this.dataChannel.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        this.onBinaryChunk?.(this, new Uint8Array(event.data));
      } else if (event.data instanceof Blob) {
        event.data.arrayBuffer().then((buf) => {
          this.onBinaryChunk?.(this, new Uint8Array(buf));
        });
      }
    };
  }

  handleSignal(payload) {
    this._signalQueue = this._signalQueue
      .then(() => this._processSignal(payload))
      .catch((err) => console.warn('WebRTC signaling error:', err));
    return this._signalQueue;
  }

  async _processSignal(payload) {
    if (this.destroyed) return;
    await this.start(false);
    if (!this.pc || this.destroyed) return;

    const { description, candidate } = payload;

    if (description) {
      const readyForOffer =
        !this.makingOffer &&
        (this.pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
      const offerCollision = description.type === 'offer' && !readyForOffer;

      this.ignoreOffer = !this.polite && offerCollision;
      if (this.ignoreOffer) return;

      this.isSettingRemoteAnswerPending = description.type === 'answer';
      try {
        await this.pc.setRemoteDescription(description);
      } finally {
        this.isSettingRemoteAnswerPending = false;
      }

      // Flush any ICE candidates that arrived before remoteDescription was ready
      while (this.pendingIceCandidates.length > 0) {
        const queued = this.pendingIceCandidates.shift();
        await this.pc.addIceCandidate(queued).catch(() => {});
      }

      if (description.type === 'offer') {
        await this.pc.setLocalDescription();
        this.sendSignal(this.remotePeer.peerId, {
          description: this.pc.localDescription,
        });
      }
    } else if (candidate) {
      if (!this.pc.remoteDescription) {
        this.pendingIceCandidates.push(candidate);
        return;
      }
      try {
        await this.pc.addIceCandidate(candidate);
      } catch (err) {
        if (!this.ignoreOffer) throw err;
      }
    }
  }

  isReady() {
    return (
      !this.destroyed &&
      this.controlChannel?.readyState === 'open' &&
      this.dataChannel?.readyState === 'open' &&
      Boolean(this.e2eeSession)
    );
  }

  async sendControl(messageObj) {
    if (!this.controlChannel || this.controlChannel.readyState !== 'open') {
      throw new Error('Control channel is not open');
    }
    if (!this.e2eeSession) {
      this.pendingControlQueue.push(messageObj);
      return;
    }

    const iv = new Uint8Array(12);
    globalThis.crypto.getRandomValues(iv);
    const plain = new TextEncoder().encode(JSON.stringify(messageObj));
    const cipher = await this.crypto.encryptBytes(
      this.e2eeSession.sessionKey,
      this.e2eeSession.mode,
      iv,
      plain
    );

    const toB64 = (bytes) => {
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    };

    this.controlChannel.send(
      JSON.stringify({
        type: 'e2ee-control',
        iv: toB64(iv),
        cipher: toB64(cipher),
      })
    );
  }

  async _flushPendingControl() {
    while (this.pendingControlQueue.length > 0 && this.isReady()) {
      const next = this.pendingControlQueue.shift();
      await this.sendControl(next);
    }
  }

  getOptimalChunkSize() {
    const maxMsg = this.pc?.sctp?.maxMessageSize;
    if (typeof maxMsg === 'number' && maxMsg >= 262144) {
      return LARGE_CHUNK_SIZE;
    }
    if (typeof maxMsg === 'number' && maxMsg >= 65536) {
      return Math.min(LARGE_CHUNK_SIZE, maxMsg - 2048);
    }
    return DEFAULT_CHUNK_SIZE;
  }

  async waitForBufferRoom() {
    const dc = this.dataChannel;
    if (!dc || dc.readyState !== 'open') {
      throw new Error('Data channel closed');
    }
    if (dc.bufferedAmount <= HIGH_WATER_MARK) return;

    await new Promise((resolve, reject) => {
      const onLow = () => {
        cleanup();
        resolve();
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Data channel closed'));
      };
      const timer = setInterval(() => {
        if (!dc || dc.readyState !== 'open') {
          onClose();
        } else if (dc.bufferedAmount <= LOW_WATER_THRESHOLD) {
          onLow();
        }
      }, 20);
      const cleanup = () => {
        clearInterval(timer);
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onClose);
      };
      dc.addEventListener('bufferedamountlow', onLow, { once: true });
      dc.addEventListener('close', onClose, { once: true });
    });
  }

  async sendBinary(uint8Array) {
    if (!this.dataChannel || this.dataChannel.readyState !== 'open') {
      throw new Error('Data channel closed');
    }
    if (this.dataChannel.bufferedAmount > HIGH_WATER_MARK) {
      await this.waitForBufferRoom();
    }
    this.dataChannel.send(uint8Array);
  }

  async inspectRoute() {
    if (!this.pc || this.destroyed) return;
    try {
      const stats = await this.pc.getStats();
      let transportPairId = null;
      let fallbackPair = null;
      const candidates = new Map();

      stats.forEach((report) => {
        if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
          candidates.set(report.id, report);
        } else if (report.type === 'transport' && report.selectedCandidatePairId) {
          transportPairId = report.selectedCandidatePairId;
        } else if (
          report.type === 'candidate-pair' &&
          (report.nominated || report.state === 'succeeded')
        ) {
          if (!fallbackPair || report.nominated) {
            fallbackPair = report;
          }
        }
      });

      const selectedPair = (transportPairId && stats.get(transportPairId)) || fallbackPair;
      if (!selectedPair) return;

      const localCand = candidates.get(selectedPair.localCandidateId);
      const remoteCand = candidates.get(selectedPair.remoteCandidateId);
      const localType = localCand?.candidateType || '';
      const remoteType = remoteCand?.candidateType || '';

      const isLanAddress = (addr = '') => {
        if (!addr) return false;
        if (addr.endsWith('.local') || addr.startsWith('fe80:') || addr.startsWith('fd') || addr.startsWith('fc')) {
          return true;
        }
        const parts = addr.split('.').map(Number);
        if (parts.length !== 4 || parts.some(Number.isNaN)) return false;
        const [a, b] = parts;
        return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
      };

      const localAddr = localCand?.address || localCand?.ip || '';
      const remoteAddr = remoteCand?.address || remoteCand?.ip || '';
      const bothHost = localType === 'host' && remoteType === 'host';
      const bothLanAddr = isLanAddress(localAddr) && isLanAddress(remoteAddr);

      let label = 'Direct P2P (Internet)';
      if (localType === 'relay' || remoteType === 'relay') {
        label = 'Encrypted Relay (TURN)';
      } else if (bothHost || bothLanAddr) {
        label = 'Direct Wi-Fi / LAN';
      }

      if (label !== this.routeLabel) {
        this.routeLabel = label;
        this.onRouteUpdate?.(this, label);
      }
    } catch {
      // Ignore stats error
    }
  }

  async getDiagnostics() {
    const base = {
      peerId: this.remotePeer.peerId,
      deviceName: this.remotePeer.deviceName,
      routeLabel: this.routeLabel,
      connectionState: this.pc?.connectionState || this.connectionState,
      iceConnectionState: this.pc?.iceConnectionState || 'unknown',
      iceGatheringState: this.pc?.iceGatheringState || 'unknown',
      maxMessageSize: this.pc?.sctp?.maxMessageSize || null,
      chunkSize: this.getOptimalChunkSize(),
      e2eeMode: this.e2eeSession?.label || 'Pending',
      localCandidate: null,
      remoteCandidate: null,
    };
    if (!this.pc || this.destroyed) return base;
    try {
      const stats = await this.pc.getStats();
      let transportPairId = null;
      let fallbackPair = null;
      const candidates = new Map();
      stats.forEach((report) => {
        if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
          candidates.set(report.id, report);
        } else if (report.type === 'transport' && report.selectedCandidatePairId) {
          transportPairId = report.selectedCandidatePairId;
        } else if (report.type === 'candidate-pair' && (report.nominated || report.state === 'succeeded')) {
          if (!fallbackPair || report.nominated) fallbackPair = report;
        }
      });
      const pair = (transportPairId && stats.get(transportPairId)) || fallbackPair;
      if (pair) {
        const lc = candidates.get(pair.localCandidateId);
        const rc = candidates.get(pair.remoteCandidateId);
        if (lc) base.localCandidate = `${lc.candidateType} (${lc.protocol || 'udp'}) ${lc.address || lc.ip || ''}`;
        if (rc) base.remoteCandidate = `${rc.candidateType} (${rc.protocol || 'udp'}) ${rc.address || rc.ip || ''}`;
      }
    } catch {
      // Ignore stats failure
    }
    return base;
  }

  _startStatsPolling() {
    this._stopStatsPolling();
    this.statsTimer = setInterval(() => this.inspectRoute(), 4000);
  }

  _stopStatsPolling() {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  destroy() {
    this.destroyed = true;
    this._clearIceWatchdog();
    this._clearDisconnectedTimer();
    this._stopStatsPolling();
    try {
      this.controlChannel?.close();
      this.dataChannel?.close();
      this.pc?.close();
    } catch {
      // Ignore cleanup errors
    }
    this.controlChannel = null;
    this.dataChannel = null;
    this.pc = null;
  }
}
