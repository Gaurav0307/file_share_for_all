// QR Code Scanner & Pairing URL Parser
// Uses BarcodeDetector when supported and falls back to jsQR for universal browser compatibility.

export function extractPairCodeFromQr(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();

  try {
    const parsed = new URL(trimmed);
    const param = parsed.searchParams.get('pair');
    if (param) {
      const normalized = param.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (normalized.length >= 4 && normalized.length <= 12) {
        return normalized;
      }
    }
  } catch {
    // Not a URL; check raw pairing code
  }

  const direct = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (direct.length >= 4 && direct.length <= 12) {
    return direct;
  }
  return null;
}

export class QrCameraScanner {
  constructor({ videoEl, onCodeDetected, onError }) {
    this.videoEl = videoEl;
    this.onCodeDetected = onCodeDetected;
    this.onError = onError;
    this.stream = null;
    this.rafId = null;
    this.running = false;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.detector =
      typeof globalThis.BarcodeDetector === 'function'
        ? new globalThis.BarcodeDetector({ formats: ['qr_code'] })
        : null;
  }

  async start() {
    if (this.running) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        'Camera access requires HTTPS (or localhost). You can still type the 6-character pairing code manually.'
      );
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      this.videoEl.srcObject = this.stream;
      await this.videoEl.play();
      this.running = true;
      this._scanLoop();
    } catch (err) {
      this.stop();
      throw new Error(err.message || 'Unable to access camera');
    }
  }

  async _scanLoop() {
    if (!this.running) return;
    if (this.videoEl.readyState >= 2 && this.videoEl.videoWidth > 0) {
      try {
        let detectedText = null;

        if (this.detector) {
          const codes = await this.detector.detect(this.videoEl);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            detectedText = codes[0].rawValue;
          }
        } else if (typeof globalThis.jsQR === 'function') {
          const w = this.videoEl.videoWidth;
          const h = this.videoEl.videoHeight;
          if (this.canvas.width !== w || this.canvas.height !== h) {
            this.canvas.width = w;
            this.canvas.height = h;
          }
          this.ctx.drawImage(this.videoEl, 0, 0, w, h);
          const imageData = this.ctx.getImageData(0, 0, w, h);
          const result = globalThis.jsQR(imageData.data, w, h, {
            inversionAttempts: 'dontInvert',
          });
          if (result?.data) {
            detectedText = result.data;
          }
        }

        if (detectedText) {
          const code = extractPairCodeFromQr(detectedText);
          if (code) {
            this.stop();
            this.onCodeDetected?.(code, detectedText);
            return;
          }
        }
      } catch (err) {
        this.onError?.(err);
      }
    }

    this.rafId = requestAnimationFrame(() => this._scanLoop());
  }

  stop() {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }
}
