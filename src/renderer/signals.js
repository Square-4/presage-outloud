// signals.js: where face metrics come from.
//   LiveSource: the Presage SmartSpectra SDK (Electron renderer entry point).
//   SimSource:  keyboard-driven fake metrics, only for trying the UI without a camera or key.
// Both emit the same events: 'status', 'validation', 'metrics' (decoded Metrics object),
// 'error', 'insight', 'stream'.

'use strict';

class Emitter {
  constructor() { this.handlers = {}; }
  on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); return this; }
  emit(ev, ...args) { for (const fn of this.handlers[ev] || []) { try { fn(...args); } catch (e) { console.error(e); } } }
}

let sdkModule = null;
let messagesModule = null;
function loadSdk() {
  if (!sdkModule) {
    sdkModule = require('@smartspectra/node-sdk/renderer');
    messagesModule = require('@smartspectra/node-sdk/messages');
  }
  return { ...sdkModule, decodeMetrics: messagesModule.decodeMetrics };
}

function nameOf(table, value) {
  for (const [k, v] of Object.entries(table || {})) if (v === value) return k.replace(/^k/, '');
  return String(value);
}

class LiveSource extends Emitter {
  constructor({ apiKey, lite = false, telemetry = false, width = 640, height = 480 }) {
    super();
    this.kind = 'live';
    this.opts = { apiKey, lite, telemetry, width, height };
    this.insightPackets = 0;
    this.stream = null;
    this.sdk = null;
  }

  requestedMetrics() {
    const { MetricType } = loadSdk();
    // Face only. No pulse, breathing or HRV is requested, so there are no vitals for the
    // SDK's automatic LLM Insights to send. EXPRESSIONS is the heaviest model; lite mode
    // drops it and reads smiles from mouth width instead.
    const m = [MetricType.FACE_LANDMARKS, MetricType.TALKING];
    if (!this.opts.lite) m.push(MetricType.EXPRESSIONS);
    return m;
  }

  async start() {
    const { SmartSpectraSDK, ProcessingStatus, ValidationCode, SmartSpectraErrorCode, decodeMetrics } = loadSdk();
    this.version = SmartSpectraSDK.version;
    // We open the camera ourselves: video only (the microphone is never requested) and at
    // 640x480 by default, which keeps frame copies light on an older laptop.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: this.opts.width }, height: { ideal: this.opts.height }, frameRate: { ideal: 30 } },
    });
    this.emit('stream', this.stream);
    const track = this.stream.getVideoTracks()[0];
    const set = track && track.getSettings ? track.getSettings() : {};
    this.camera = { width: set.width, height: set.height, fps: set.frameRate };
    this.sent = 0; this.dropped = 0; this.retries = 0; this.stopping = false;

    const sdk = new SmartSpectraSDK({
      apiKey: this.opts.apiKey,
      requestedMetrics: this.requestedMetrics(),
      enableTelemetry: !!this.opts.telemetry,
      enableAccumulatedOutput: false,
    });
    this.sdk = sdk;
    sdk.on('processingStatus', (s) => {
      this.emit('status', nameOf(ProcessingStatus, s).toLowerCase());
      // A transient failure (for example a network hiccup) puts the SDK in kError and stops
      // processing. Rebuild and restart it a few times instead of leaving the user stuck.
      if (s === ProcessingStatus.kError && !this.stopping && this.retries < 3) {
        this.retries++;
        this.emit('recovering', this.retries);
        setTimeout(async () => {
          if (this.stopping || this.sdk !== sdk) return;
          try { await sdk.reset(); await sdk.start(); } catch (e) { this.emit('error', { name: 'RestartFailed', message: String((e && e.message) || e), retryable: false }); }
        }, 1500);
      }
    });
    // Frames the SDK accepted vs dropped: tells a slow camera apart from a busy CPU.
    sdk.on('frameSentThrough', (ok) => { if (ok) this.sent++; else this.dropped++; });
    sdk.on('validationStatus', (code, _ts, hint) => {
      this.emit('validation', { code, name: nameOf(ValidationCode, code), ok: code === ValidationCode.kOk,
        tuning: code === ValidationCode.kCameraTuning, hint: hint || '' });
    });
    sdk.on('metrics', (buf) => {
      let m;
      try { m = decodeMetrics(buf); } catch (e) { console.warn('[outloud] decode failed', e); return; }
      if (!m || m instanceof Uint8Array) return;
      this.emit('metrics', m);
    });
    // Out Loud never asks for AI insights. If the SDK delivers one on its own we count it
    // and show the count on screen, so nothing leaves quietly. The content is discarded.
    sdk.on('insight', () => { this.insightPackets++; this.emit('insight', this.insightPackets); });
    sdk.on('error', (code, message, retryable) => {
      this.emit('error', { code, name: nameOf(SmartSpectraErrorCode, code), message: String(message || ''), retryable: !!retryable });
    });
    sdk.useMediaStream(this.stream);
    await sdk.start();
  }

  diag() { return { camera: this.camera, sent: this.sent, dropped: this.dropped, retries: this.retries }; }

  async stop() {
    this.stopping = true;
    const sdk = this.sdk; this.sdk = null;
    if (sdk) {
      try { await sdk.stop(); } catch { /* already stopped */ }
      try { sdk.destroy(); } catch { /* already destroyed */ }
    }
    if (this.stream) { for (const t of this.stream.getTracks()) t.stop(); this.stream = null; }
    this.emit('stream', null);
    this.emit('status', 'idle');
  }
}

// ---------------------------------------------------------------------------------------
// Simulator. Hold T to "talk", hold S to "smile". Produces landmark sets with only the
// points the detector reads, at 30 Hz, in packets of 3 like a real stream.
class SimSource extends Emitter {
  constructor() {
    super();
    this.kind = 'simulated';
    this.insightPackets = 0;
    this.talk = false;
    this.smile = false;
    this.timer = null;
    this.version = 'simulator';
  }

  points(t) {
    const pts = new Array(468);
    const eyeL = { x: 0.42, y: 0.42 }, eyeR = { x: 0.58, y: 0.42 };
    const eye = 0.16;
    const noise = () => (Math.random() - 0.5) * 0.002;
    let gap = 0.01 + noise();
    if (this.talk) gap = 0.02 + 0.11 * Math.abs(Math.sin(t * Math.PI * 4.2)) + noise() * 3;
    const width = (this.smile ? 0.62 : 0.52) * eye;
    const cy = 0.62;
    pts[33] = eyeL; pts[263] = eyeR;
    pts[13] = { x: 0.5, y: cy - (gap * eye) / 2 };
    pts[14] = { x: 0.5, y: cy + (gap * eye) / 2 };
    pts[61] = { x: 0.5 - width / 2, y: cy };
    pts[291] = { x: 0.5 + width / 2, y: cy };
    for (let i = 0; i < 468; i++) if (!pts[i]) pts[i] = { x: 0.5, y: 0.5 };
    return pts;
  }

  async start() {
    this.emit('status', 'starting');
    const t0 = performance.now();
    let frame = 0;
    setTimeout(() => this.emit('status', 'running'), 600);
    this.emit('validation', { code: 10, name: 'CameraTuning', ok: false, tuning: true, hint: '' });
    setTimeout(() => this.emit('validation', { code: 0, name: 'Ok', ok: true, tuning: false, hint: '' }), 1200);
    this.timer = setInterval(() => {
      const nowS = (performance.now() - t0) / 1000;
      const landmarks = [], talking = [], expression = [];
      for (let k = 2; k >= 0; k--) {
        const t = nowS - k / 30;
        const ts = Math.round((Date.now() / 1000 - k / 30) * 1e6);
        landmarks.push({ value: this.points(t), stable: true, timestamp: ts });
        frame++;
        if (frame % 3 === 0) talking.push({ detected: this.talk && Math.random() < 0.3, stable: true, timestamp: ts });
        if (frame % 6 === 0) {
          const happy = this.smile ? 80 + Math.random() * 15 : 5 + Math.random() * 10;
          expression.push({ stable: true, timestamp: ts, scores: [{ type: 5, confidence: happy }, { type: 6, confidence: 100 - happy }] });
        }
      }
      this.emit('metrics', { face: { landmarks, talking, expression } });
    }, 100);
  }

  async stop() {
    clearInterval(this.timer); this.timer = null;
    this.emit('status', 'idle');
  }
}

module.exports = { LiveSource, SimSource, Emitter };
