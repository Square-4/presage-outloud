// signals.js: where face metrics come from.
//   NativeSource: the Presage SmartSpectra SDK in a background process that opens the
//                 webcam itself (src/sdk-host.js). The default: no video reaches the window.
//   LiveSource:   the SmartSpectra renderer SDK fed from the window's own camera stream.
//                 Fallback (CAMERA=browser, or when the native camera cannot open).
//   SimSource:    keyboard-driven fake metrics, only for trying the UI without a camera or key.
// All emit the same events: 'status', 'validation', 'metrics' (decoded Metrics object),
// 'error', 'fatal', 'recovering', 'insight', 'stream'.

'use strict';

const { LM } = require('./detector');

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
    this.stopping = false;
    const { SmartSpectraSDK, ProcessingStatus, ValidationCode, SmartSpectraErrorCode, decodeMetrics } = loadSdk();
    this.version = SmartSpectraSDK.version;
    // We open the camera ourselves: video only (the microphone is never requested) and at
    // 640x480 by default, which keeps frame copies light on an older laptop.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: this.opts.width }, height: { ideal: this.opts.height }, frameRate: { ideal: 30 } },
    });
    if (this.stopping) { // cancelled while the camera permission / device was opening
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
      throw Object.assign(new Error('Stopped while starting'), { name: 'Stopped' });
    }
    this.emit('stream', this.stream);
    const track = this.stream.getVideoTracks()[0];
    const set = track && track.getSettings ? track.getSettings() : {};
    this.camera = { width: set.width, height: set.height, fps: set.frameRate };
    this.sent = 0; this.dropped = 0; this.retries = 0; this.lastErrorCode = null; this.runningSince = 0;

    const sdk = new SmartSpectraSDK({
      apiKey: this.opts.apiKey,
      requestedMetrics: this.requestedMetrics(),
      enableTelemetry: !!this.opts.telemetry,
      enableAccumulatedOutput: false,
    });
    this.sdk = sdk;
    sdk.on('processingStatus', (s) => {
      this.emit('status', nameOf(ProcessingStatus, s).toLowerCase());
      // Running again after a reconnect: forget the old error, so a later stop is judged
      // on its own reason, not on the NetworkError from before.
      if (s === ProcessingStatus.kRunning) { this.lastErrorCode = null; this.runningSince = Date.now(); }
      // After half a minute of steady running, a later drop gets its own two reconnects.
      if (s === ProcessingStatus.kError && this.runningSince && Date.now() - this.runningSince > 30000) this.retries = 0;
      // A network hiccup (the SDK re-checks usage credits during a session) puts the SDK in
      // kError. Restart it, at most twice. Every other error waits for the user: Presage asks
      // hosts not to restart automatically after SustainedLowFrameRate, for example.
      if (s !== ProcessingStatus.kError || this.stopping) return;
      // The 'error' naming the reason can arrive just after this status: decide a moment later.
      setTimeout(() => {
        if (this.stopping || this.sdk !== sdk) return;
        const code = this.lastErrorCode;
        this.lastErrorCode = null;
        if (code === SmartSpectraErrorCode.kNetworkError && this.retries < 2) {
          this.retries++;
          this.emit('recovering', this.retries);
          setTimeout(async () => {
            if (this.stopping || this.sdk !== sdk) return;
            try { await sdk.reset(); await sdk.start(); } catch (e) { this.emit('fatal', 'RestartFailed'); }
          }, 1500);
        } else {
          this.emit('fatal', code == null ? 'error' : nameOf(SmartSpectraErrorCode, code));
        }
      }, 150);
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
      this.lastErrorCode = code;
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
    for (const [u, d] of LM.LIP_PAIRS) {
      pts[u] = { x: 0.5, y: cy - (gap * eye) / 2 };
      pts[d] = { x: 0.5, y: cy + (gap * eye) / 2 };
    }
    pts[61] = { x: 0.5 - width / 2, y: cy };
    pts[291] = { x: 0.5 + width / 2, y: cy };
    for (let i = 0; i < 468; i++) if (!pts[i]) pts[i] = { x: 0.5, y: 0.5 };
    return pts;
  }

  async start() {
    this.emit('status', 'starting');
    const t0 = performance.now();
    let frame = 0;
    // Browser preview only: #fps=8&lag=3 imitates a slow laptop (few readings, seconds late).
    const q = typeof location === 'object' ? new URLSearchParams(location.hash.slice(1)) : new URLSearchParams();
    const fps = Number(q.get('fps')) || 30, lag = Number(q.get('lag')) || 0;
    setTimeout(() => this.emit('status', 'running'), 600);
    this.emit('validation', { code: 10, name: 'CameraTuning', ok: false, tuning: true, hint: '' });
    setTimeout(() => this.emit('validation', { code: 0, name: 'Ok', ok: true, tuning: false, hint: '' }), 1200);
    this.timer = setInterval(() => {
      const nowS = (performance.now() - t0) / 1000;
      const landmarks = [], talking = [], expression = [];
      if (fps < 30 && Math.random() > fps / 30) return;
      for (let k = fps < 30 ? 0 : 2; k >= 0; k--) {
        const t = nowS - k / 30;
        const ts = Math.round((Date.now() / 1000 - k / 30) * 1e6);
        landmarks.push({ value: this.points(t), stable: true, timestamp: ts });
        frame++;
        if (frame % (fps < 30 ? 1 : 3) === 0) talking.push({ detected: this.talk && Math.random() < 0.3, stable: true, timestamp: ts });
        if (frame % (fps < 30 ? 1 : 6) === 0) {
          const happy = this.smile ? 80 + Math.random() * 15 : 5 + Math.random() * 10;
          expression.push({ stable: true, timestamp: ts, scores: [{ type: 5, confidence: happy }, { type: 6, confidence: 100 - happy }] });
        }
      }
      const m = { face: { landmarks, talking, expression } };
      if (lag) setTimeout(() => { if (this.timer) this.emit('metrics', m); }, lag * 1000 * Math.min(1, nowS / 6)); else this.emit('metrics', m);
    }, fps < 30 ? 1000 / 30 : 100);
  }

  async stop() {
    clearInterval(this.timer); this.timer = null;
    this.emit('status', 'idle');
  }
}

// ---------------------------------------------------------------------------------------
// Native camera: the SDK runs in a background process and opens the webcam itself.
class NativeSource extends Emitter {
  constructor(host, { lite = false, width = 640, height = 480, testVideo = false }) {
    super();
    this.kind = 'live';
    this.native = true;
    this.host = host;
    this.opts = { lite, width, height, testVideo };
    this.insightPackets = 0;
    this.sent = 0; this.dropped = 0; this.retries = 0;
    this.camera = { width, height, fps: 30, native: true };
    this.version = '';
    this.off = null;
  }

  start() {
    const { decodeMetrics } = require('@smartspectra/node-sdk/messages');
    this.stopping = false; this.lastErrorCode = null; this.lastErrorName = null;
    this.off = this.host.onSdk((m) => this.onMessage(m, decodeMetrics));
    this.emit('stream', null);
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.host.sdkStart({ lite: this.opts.lite }).then((ok) => {
        if (!ok && this.pending) { this.pending = null; reject(Object.assign(new Error('No API key'), { sdkName: 'NoKey' })); }
      }, (e) => { if (this.pending) { this.pending = null; reject(e); } });
    });
  }

  onMessage(m, decodeMetrics) {
    if (!m || this.stopping && m.kind !== 'stopped') return;
    switch (m.kind) {
      case 'started':
        this.version = m.version || '';
        if (this.pending) { this.pending.resolve(); this.pending = null; }
        break;
      case 'startFailed': {
        const err = Object.assign(new Error(m.message || 'SmartSpectra could not start'), { sdkName: m.name, sdkCode: m.code });
        if (this.pending) { this.pending.reject(err); this.pending = null; } else this.emit('fatal', m.name || 'RestartFailed');
        break;
      }
      case 'status':
        this.emit('status', m.status);
        if (m.status === 'running') { this.lastErrorCode = null; this.lastErrorName = null; this.runningSince = Date.now(); }
        if (m.error && this.runningSince && Date.now() - this.runningSince > 30000) this.retries = 0;
        if (m.error && !this.stopping && !this.pending) {
          // The 'error' message naming the reason can arrive just after this status, so
          // decide a moment later. Same policy as the window-side path: restart only after
          // a dropped connection; everything else waits for the user.
          setTimeout(() => {
            if (this.stopping) return;
            const reason = this.lastErrorName;
            this.lastErrorCode = null; this.lastErrorName = null;
            // TimestampGap: the laptop stalled while the camera ran (seen while the models load).
            if ((reason === 'NetworkError' || reason === 'TimestampGap') && this.retries < 2) {
              this.retries++;
              this.emit('recovering', this.retries, reason);
              setTimeout(() => { if (!this.stopping) this.host.sdkRestart(); }, 1500);
            } else {
              this.emit('fatal', reason || 'error');
            }
          }, 150);
        }
        break;
      case 'validation':
        this.emit('validation', { code: m.code, name: m.name, ok: m.ok, tuning: m.code === 10, hint: m.hint || '' });
        break;
      case 'metrics': {
        let d;
        try { d = decodeMetrics(m.buf); } catch (e) { console.warn('[outloud] decode failed', e); return; }
        if (d && !(d instanceof Uint8Array)) this.emit('metrics', d);
        break;
      }
      case 'insight':
        this.insightPackets++; this.emit('insight', this.insightPackets);
        break;
      case 'error':
        this.lastErrorCode = m.code; this.lastErrorName = m.name;
        this.emit('error', { code: m.code, name: m.name, message: m.message, retryable: m.retryable });
        break;
      case 'frames':
        this.sent = m.sent; this.dropped = m.dropped;
        break;
      case 'hostExit':
        if (this.pending) { const p = this.pending; this.pending = null; p.reject(Object.assign(new Error('The SDK process exited'), { sdkName: 'HostExited' })); }
        else if (!this.stopping) this.emit('fatal', 'HostExited');
        break;
      default: break;
    }
  }

  diag() { return { camera: this.camera, sent: this.sent, dropped: this.dropped, retries: this.retries }; }

  async stop() {
    this.stopping = true;
    if (this.pending) { const p = this.pending; this.pending = null; p.reject(Object.assign(new Error('Stopped while starting'), { name: 'Stopped', sdkName: 'Stopped' })); }
    try { await this.host.sdkStop(); } catch { /* host gone */ }
    if (this.off) { try { this.off(); } catch { /* ignore */ } this.off = null; }
    this.emit('status', 'idle');
  }
}

module.exports = { LiveSource, NativeSource, SimSource, Emitter };
