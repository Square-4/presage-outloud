// app.js: Out Loud renderer. Screens: home (consent + deck) -> calibration -> study -> summary.

'use strict';

const { SignalState, Calibration, CardFlow, PHASES, LEAD_S, MOUTH_OPEN, DEFAULTS, STANDARD } = require('./detector');
const { parseDeck, buildSession, countDue, grade, SessionQueue } = require('./deck');
const { LiveSource, NativeSource, SimSource } = require('./signals');
const { WordCheck } = require('./words');
const { openMic } = require('./mic');
const { vocabulary, spokenForms } = require('./answers');

const $ = (id) => document.getElementById(id);
const nowS = () => performance.now() / 1000;
const SESSION_SIZE = 12;

// ---- host: Electron preload bridge, or a browser stand-in for the simulator ----------
const webHost = {
  web: true,
  async config() { return { web: true, simulate: true, speech: true, hasKey: false, telemetry: false, lite: false, dataFile: 'this browser (localStorage)' }; },
  async decks() { const r = await fetch('dist/decks.json'); return r.json(); },
  async loadProgress() { try { return JSON.parse(localStorage.getItem('outloud.progress') || '{}'); } catch { return {}; } },
  async saveProgress(p) { localStorage.setItem('outloud.progress', JSON.stringify(p)); return true; },
  async deleteProgress() { localStorage.removeItem('outloud.progress'); return true; },
  async openDecks() { return ''; },
};
const host = window.outloudHost || webHost;
const dlog = (obj) => { try { if (host.log) host.log({ t: +performance.now().toFixed(0), ...obj }); } catch { /* ignore */ } };

const app = { startGen: 0, stopping: null,
  config: null,
  decks: [],
  deckId: null,
  progress: {},
  source: null,
  signal: new SignalState(),
  lastMetricsWall: -Infinity,
  insightPackets: 0,
  mode: 'keys',            // 'camera' | 'keys'
  smileOff: false,
  soundOnly: false,        // Speak mode without lips, when the camera can't read them
  answerMode: 'silent',    // 'speak' (camera and microphone) | 'silent' (camera only); chosen on the home screen
  words: new WordCheck(),
  mic: 'off',              // 'off' | 'starting' | 'on' | 'failed'
  micLevel: 0, micPeak: 0, heardText: '',
  screen: 'home',
  validation: null,
  lipTrace: [],
  lag: 0, weak: null, weakSince: null, lmPerS: null,
};

// ---- small helpers ---------------------------------------------------------------------
function setPreviewMode(mode) {
  app.previewMode = mode;
  for (const k of ['calib', 'study']) {
    $(k + '-video').hidden = mode === 'points';
    $(k + '-points').hidden = mode !== 'points';
  }
}

// Mouth outlines in drawing order (MediaPipe face mesh).
const LIP_OUTER = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185];
const LIP_INNER = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191];
const LIP_IDX = new Set([...LIP_OUTER, ...LIP_INNER]);
function bounds(pts, idx) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (p) => { if (!p) return; if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; };
  if (idx) for (const i of idx) add(pts[i]); else for (const p of pts) add(p);
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}
function drawMouth(ctx, pts, at) {
  const path = (idx) => { ctx.beginPath(); idx.forEach((i, k) => { const [x, y] = at(pts[i]); if (k) ctx.lineTo(x, y); else ctx.moveTo(x, y); }); ctx.closePath(); };
  path(LIP_OUTER); ctx.fillStyle = 'rgba(255, 122, 89, 0.35)'; ctx.fill(); ctx.strokeStyle = '#ff7a59'; ctx.stroke();
  path(LIP_INNER); ctx.fillStyle = '#0d0b12'; ctx.fill(); ctx.stroke();
}
// Left: the whole face as points. Right: the mouth, enlarged, so you can check the tracking.
function drawPoints(canvasId) {
  const c = $(canvasId);
  if (!c || c.hidden || c.offsetParent === null) return;
  const pts = fresh() ? app.points : null;
  const usable = Array.isArray(pts) && pts.length >= 468;
  // Only draw when a new set arrived: redrawing the same points costs the SDK processor time.
  const key = usable ? pts : (app.source ? 'looking' : 'off');
  if (app.drawn && app.drawn.canvas === canvasId && app.drawn.key === key) return;
  app.drawn = { canvas: canvasId, key };
  const ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  ctx.clearRect(0, 0, W, H);
  if (!usable) {
    ctx.fillStyle = '#6d6582'; ctx.font = '15px system-ui'; ctx.textAlign = 'center';
    ctx.save(); ctx.scale(-1, 1);
    ctx.fillText(app.source ? 'Looking for your face...' : 'Camera off', -W / 2, H / 2);
    ctx.restore();
    return;
  }
  const f = bounds(pts), m = bounds(pts, LIP_OUTER);
  if (!f || !m) return;
  // The canvas is mirrored by CSS, so the face goes on the right here to appear on the left.
  const target = { cx: (f.x0 + f.x1) / 2, cy: (f.y0 + f.y1) / 2, s: Math.min((W * 0.40) / (f.x1 - f.x0), (H * 0.84) / (f.y1 - f.y0)) };
  const v = app.view && app.view.canvas === canvasId ? app.view : (app.view = { canvas: canvasId, ...target });
  for (const k of ['cx', 'cy', 's']) v[k] += (target[k] - v[k]) * 0.3; // so the picture doesn't jump
  const face = (p) => [W * 0.76 + (p.x - v.cx) * v.s, H / 2 + (p.y - v.cy) * v.s];
  ctx.fillStyle = 'rgba(200, 190, 230, 0.7)';
  for (let i = 0; i < 468; i++) { if (LIP_IDX.has(i) || !pts[i]) continue; const [x, y] = face(pts[i]); ctx.fillRect(x - 0.7, y - 0.7, 1.4, 1.4); }
  ctx.lineWidth = 1; drawMouth(ctx, pts, face);
  // Fixed scale (from the face size), so opening your mouth looks like opening.
  const ms = v.s * 2.6, mx = (m.x0 + m.x1) / 2, my = (m.y0 + m.y1) / 2;
  ctx.strokeStyle = 'rgba(200, 190, 230, 0.25)'; ctx.beginPath(); ctx.moveTo(W * 0.52, H * 0.1); ctx.lineTo(W * 0.52, H * 0.9); ctx.stroke();
  ctx.lineWidth = 2.5; drawMouth(ctx, pts, (p) => [W * 0.26 + (p.x - mx) * ms, H / 2 + (p.y - my) * ms]);
}

function show(screen) {
  for (const id of ['home', 'calib', 'study', 'summary']) $('screen-' + id).hidden = id !== screen;
  app.screen = screen;
}

function banner(text, kind = 'error') {
  const b = $('banner');
  if (!text) { b.hidden = true; return; }
  b.textContent = text; b.className = 'banner' + (kind === 'info' ? ' info' : ''); b.hidden = false;
}

function setMicChip() {
  const c = $('chip-mic'), on = app.mic === 'on' || app.mic === 'starting', sim = app.mic === 'sim';
  c.textContent = on ? 'Microphone on' : sim ? 'SIMULATED microphone' : 'Microphone off';
  c.className = 'chip' + (on ? ' live' : sim ? ' sim' : '');
  const show = on || sim;
  $('mic-off').hidden = show; $('mic-on').hidden = !show; $('calib-mic-row').hidden = !show;
  $('sim-hear').hidden = !sim;
}

function setSourceChip() {
  const c = $('chip-source');
  if (!app.source) { c.textContent = 'Camera off'; c.className = 'chip'; return; }
  if (app.source.kind === 'simulated') { c.textContent = 'SIMULATED signals'; c.className = 'chip sim'; return; }
  c.textContent = 'Camera on · SmartSpectra live'; c.className = 'chip live';
}

// Eye distance in pixels (how big the face is), nose-to-chin and eyes-to-nose length in eye
// distances (the angle the camera sees), head roll.
function faceSize(face) {
  const l = (face.landmarks || []).at(-1), v = l && l.value;
  if (!v || !v[33] || !v[263] || !v[1] || !v[152]) return {};
  const eye = Math.hypot(v[263].x - v[33].x, v[263].y - v[33].y);
  return { eye: Math.round(eye), jaw: +(Math.hypot(v[152].x - v[1].x, v[152].y - v[1].y) / eye).toFixed(3),
    nose: +(((v[1].y - (v[33].y + v[263].y) / 2)) / eye).toFixed(3), roll: +((v[263].y - v[33].y) / eye).toFixed(3), stable: l.stable ? 1 : 0 };
}

// A face seen at a steep angle looks squashed: the nose-to-chin length shrinks and the lips merge
// into one line, so an open mouth reads as closed. Close to a laptop the angle is steepest.
// Used only as advice when the lips can't be read.
function postureTip(face) {
  const s = faceSize(face || {});
  if (!s.eye) return null;
  if (s.eye > 0.16 * ((app.config && app.config.width) || 640)) return 'Sit further back, about an arm\'s length from the screen.';
  if (s.jaw < 0.745) return 'Lift your chin a little and look straight at the camera, not down at the keyboard.';
  return null;
}

// Practice log only: lip gap, activity and flags per packet, numbers only.
function logTrace(m) {
  const s = app.signal, face = m.face || {};
  dlog({ ev: 'trace', sdk: s.latestT == null ? null : +s.latestT.toFixed(2), n: (face.landmarks || []).length, mouth: s.mouth == null ? null : +s.mouth.toFixed(4), act: +s.activity.toFixed(3),
    flag: (face.talking || []).map((x) => (x.detected ? 1 : 0)).join(''), happy: s.happy == null ? null : Math.round(s.happy), width: s.width == null ? null : +s.width.toFixed(3), ...faceSize(face) });
}

// ---- capture time ----------------------------------------------------------------------
// On a busy laptop the SDK's readings can arrive seconds late, and several at once. Calibration
// and cards go by when the camera saw something, not when the reading arrived. Live readings
// carry the computer's own clock (microseconds since 1970), so their age is known exactly.
function captureTime(sdkT) {
  const age = sdkT != null && sdkT > 1e9 ? Date.now() / 1000 - sdkT : null; // a test file has its own clock
  app.lag = age != null && age > 0 && age < 60 ? age : 0;
  return nowS() - app.lag;
}

// Tracking is weak when readings are late, rare or missing. Then the card says so and offers Space.
function trackWeakness(t) {
  const late = app.lag > 1.5, gone = !fresh() || !app.signal.face, few = app.lmPerS != null && app.lmPerS < 4;
  if (!(late || gone || few)) { app.weakSince = null; app.weak = null; return; }
  if (app.weakSince == null) app.weakSince = t;
  if (t - app.weakSince < 1.5) return;
  const why = !app.signal.counts.landmarks ? 'The camera is starting' : gone ? "I can't see your lips" : late ? `Tracking is ${app.lag.toFixed(0)} s behind` : 'Tracking is weak';
  if (!app.weak) dlog({ ev: 'weak', why, lag: +app.lag.toFixed(2), lmPerS: app.lmPerS });
  app.weak = why;
}

// The SDK can keep repeating one set of face points while the camera runs on. Restart it, at
// most three times per run of the app; calibration thresholds and the card survive.
async function watchStuck(t) {
  if (!app.source || app.source.kind !== 'live' || app.restartingStuck) return;
  const s = app.signal;
  if (!(fresh() && s.stuck() && s.latestT - s.stuckSince > 5) || (app.stuckRestarts || 0) >= 3) return;
  app.stuckRestarts = (app.stuckRestarts || 0) + 1; app.restartingStuck = true;
  dlog({ ev: 'stuck-restart', n: app.stuckRestarts, screen: app.screen });
  const text = 'The face tracker got stuck. Restarting it, a few seconds...';
  try {
    if (calib.active) { await beginCalibration('live'); return; }
    if (app.screen !== 'study') return;
    banner(text, 'info');
    const ok = await startSource('live');
    if (ok === true) { if (app.calibration) app.signal.setThresholds(app.calibration.thresholds); if (study.flow) study.flow.o.needWords = speakMode(); if (!$('banner').hidden && $('banner').textContent === text) banner(null); }
  } finally { app.restartingStuck = false; }
}

function fresh() { return nowS() - app.lastMetricsWall < 1.0; }

function liveSnapshot() {
  const s = app.signal.snapshot();
  if (!fresh()) return { ...s, face: false, speaking: false, smiling: false };
  return s;
}

const HINTS = {
  NoFaceFound: "I can't see your face", MultipleFacesFound: 'One face at a time, please',
  FaceNotCentered: 'Move to the middle of the picture', FaceSizeOutOfRange: 'Adjust your distance a little',
  TooDark: 'More light on your face, please', TooBright: 'Too bright: turn away from the window',
  CameraTuning: 'Camera adjusting...', FrameRateTooLow: 'Camera is slow: more light helps',
  ExcessiveMotion: 'Hold still for a moment', FaceTooClose: 'Sit back a little', FaceTooFar: 'Come a little closer',
  FaceTooHigh: 'Move down a little', FaceTooLow: 'Move up a little', FaceNotForward: 'Face the screen',
};

function hintText() {
  const v = app.validation;
  if (!app.source) return '';
  if (!v) return 'Starting the camera...';
  if (v.ok && app.lag > 1.2) return 'Laptop busy: close other apps, plug in. Tracking is ' + app.lag.toFixed(0) + ' s behind';
  if (v.ok) return fresh() && app.signal.face ? '' : 'Waiting for face measurements...';
  if (v.name === 'ChestNotVisible') return '';
  return HINTS[v.name] || v.hint || v.name;
}

const ERRORS = {
  AuthenticationFailed: 'Presage did not accept the API key. Check PRESAGE_API_KEY in the .env file, then restart.',
  CreditExhausted: 'Your Presage credits are used up for now. Keys-only mode still works.',
  MetricNotAuthorized: 'Your Presage plan does not include a requested face metric. Try LITE=1 in .env, or redeem the Premium code.',
  NetworkError: 'Lost the connection to Presage (the SDK re-checks your credits during a session). Check the internet, then try again.',
  SustainedLowFrameRate: 'SmartSpectra stopped: fewer than about 25 camera frames a second reached it, the minimum Presage asks for. Close other apps, plug in the charger, add light, then try again.',
  RestartFailed: 'SmartSpectra could not restart after a dropped connection. Try again.',
  InputUnavailable: 'The camera is not available. Close other apps that use it and try again.',
  HostExited: 'The background SmartSpectra process stopped unexpectedly. Try again.',
};
// The background camera failed once this run: use the window camera from then on.
const FALLBACK_ERRORS = new Set(['InputUnavailable', 'HostExited', 'StartError']);
function nativeAllowed() { return !app.nativeFailed && app.config.camera !== 'browser'; }
function markNativeFailed() { app.nativeFailed = true; if (host.nativeFailed) host.nativeFailed(); }

// ---- source lifecycle ------------------------------------------------------------------
async function startSource(kind, forceBrowser = false) {
  const gen = ++app.startGen;
  await stopSource();
  if (app.stopping) await app.stopping; // the previous camera must be fully off first
  if (gen !== app.startGen) return 'stale';
  app.signal.reset();
  app.lastMetricsWall = 0; // the old source's last packet must not count as "fresh"
  app.signal.setThresholds({ ...DEFAULTS });
  app.validation = null;
  app.insightPackets = 0;
  app.prevSent = 0; app.prevDropped = 0; app.fpsIn = null; app.dropIn = null;
  const native = kind !== 'sim' && !forceBrowser && nativeAllowed() && typeof host.sdkStart === 'function';
  let browserKey = app.config.apiKey;
  if (kind !== 'sim' && !native && !browserKey && host.browserKey) browserKey = await host.browserKey();
  const src = kind === 'sim' ? new SimSource()
    : native ? new NativeSource(host, { lite: app.config.lite, width: app.config.width, height: app.config.height, testVideo: app.config.testVideo })
    : new LiveSource({ apiKey: browserKey, lite: app.config.lite, telemetry: app.config.telemetry, width: app.config.width, height: app.config.height });
  app.points = null; app.lag = 0; app.maxLag = 0; app.weak = null; app.weakSince = null; app.lmPerS = null; app.lmPrev = null;
  setPreviewMode(native ? 'points' : 'video');
  app.source = src;
  // Events from a source that has since been replaced (it can still be shutting down) are ignored.
  const on = (ev, fn) => src.on(ev, (...a) => { if (app.source === src) fn(...a); });
  on('metrics', (m) => {
    // Native camera: the newest set of face points is kept only to draw the preview.
    if (native && m.face && m.face.landmarks && m.face.landmarks.length) app.points = m.face.landmarks[m.face.landmarks.length - 1].value;
    if (app.signal.ingest(m)) {
      if (app.config.practiceLog) logTrace(m);
      app.lastMetricsWall = nowS();
      const seen = captureTime(app.signal.latestT);
      if (m.face && m.face.landmarks && m.face.landmarks.length) app.posture = postureTip(m.face);
      const lips = app.signal.snapshot();
      app.words.sawLips(Date.now() - app.lag * 1000, lips.byLips || lips.talking, lips.byLips);
      if (calib.active) calib.sample(seen);
      studyStep(seen);
    }
  });
  on('validation', (v) => { if (!app.validation || app.validation.name !== v.name) dlog({ ev: 'validation', name: v.name }); app.validation = v; });
  app.sdkDown = null;
  on('status', (s) => { dlog({ ev: 'status', s }); if (s === 'running') { app.sdkDown = null; if (!$('banner').hidden && $('banner').classList.contains('info')) banner(null); } });
  // The SDK stopped for good (not a dropped connection it is retrying): say why, and stop
  // calibration with the real reason instead of a misleading "couldn't see your lips".
  on('fatal', (name) => {
    dlog({ ev: 'sdk-fatal', name });
    app.sdkDown = name || 'error';
    // The background camera opened, then failed (for example another app took it): switch
    // to the window camera, as when it fails to open at all.
    if (src.native && (name === 'InputUnavailable' || name === 'HostExited')) {
      markNativeFailed();
      const wasCalibrating = calib.active;
      banner('The background camera stopped, so Out Loud is switching to the window camera.', 'info');
      stopSource().then(async () => {
        if (app.source || (app.screen !== 'calib' && app.screen !== 'study')) return; // user moved on
        if (wasCalibrating) { beginCalibration('live', true); return; }
        const ok = await startSource('live', true);
        // keep this session's calibration: same person, same light
        if (ok === true && app.calibration) app.signal.setThresholds(app.calibration.thresholds);
      });
      return;
    }
    const why = ERRORS[name] || `SmartSpectra stopped (${name || 'error'}).`;
    if (calib.active) { failCalibration(why); return; }
    banner(app.screen === 'study' ? why + ' Keys still work: Space shows the answer, Y or N grades it.' : why);
  });
  on('recovering', (n, reason) => {
    dlog({ ev: 'recovering', n, reason });
    if (calib.active) { resetCalibration(); renderPhases(); $('calib-say').textContent = 'One moment, then we start again...'; } // half a calibration is no use
    app.reconnectNote = reason === 'TimestampGap' ? 'The camera stalled for a moment. Restarting it...' : `The connection to Presage dropped. Reconnecting (attempt ${n} of 2)...`; banner(app.reconnectNote, 'info'); });
  on('insight', (n) => { app.insightPackets = n; renderPrivacyMini(); });
  on('stream', (stream) => { $('calib-video').srcObject = stream; $('study-video').srcObject = stream; for (const id of ['calib-video', 'study-video']) $(id).play().catch(() => {}); });
  on('error', (e) => {
    console.warn('[outloud] SDK error', e);
    dlog({ ev: 'sdk-error', name: e.name, retryable: e.retryable, message: e.message });
    app.lastErrorName = e.name;
    // Errors that stop the SDK are reported through 'fatal' (or retried, for a dropped
    // connection). The rest are frame-level hiccups the SDK recovers from on its own.
  });
  $('calib-sim').hidden = $('study-sim').hidden = src.kind !== 'simulated';
  setSourceChip();
  renderPrivacyMini();
  try {
    await src.start();
    if (app.source !== src) return 'stale'; // cancelled or replaced while starting
    await startWords(src.kind === 'simulated');
    if (app.source !== src) return 'stale';
  } catch (err) {
    if (app.source !== src) return 'stale';
    dlog({ ev: 'start-failed', native, name: err && (err.sdkName || err.name), message: err && err.message });
    // The native camera could not open (driver, privacy setting, another app): fall back to
    // the window's own camera, which goes through Chromium's camera stack instead.
    if (native && err && FALLBACK_ERRORS.has(err.sdkName)) {
      markNativeFailed();
      await stopSource();
      if (gen !== app.startGen) return 'stale'; // cancelled meanwhile
      banner('The background camera did not open, so Out Loud is using the window camera instead.', 'info');
      return startSource(kind, true);
    }
    const name = err && (err.sdkName || err.name);
    if (ERRORS[name]) { banner(ERRORS[name]); await stopSource(); return false; }
    if (name === 'NotAllowedError') banner('Camera permission was refused. Out Loud cannot read your lips without it; keys-only mode still works.');
    else if (name === 'NotFoundError' || name === 'NotReadableError') banner('No camera could be opened. Is another app using it?');
    else banner('Could not start SmartSpectra: ' + ((err && err.message) || err));
    await stopSource();
    return false;
  }
  return true;
}

// Bumping startGen makes any start still in progress give up (Cancel, Back to decks).
function cancelStarts() { app.startGen++; }

// ---- Speak mode: the microphone ----------------------------------------------------------
// The word check runs in its own process (src/speech-host.js); the microphone is open only while the
// camera is on.
let mic = null, micGen = 0;
async function startWords(simulated) {
  stopWords();
  if (app.answerMode !== 'speak') return;
  const deck = currentDeck();
  app.micLevel = 0; app.micPeak = 0; app.heardText = '';
  if (simulated) app.mic = 'sim';
  else {
    const gen = ++micGen;
    app.mic = 'starting';
    const ok = host.wordsStart ? await host.wordsStart(vocabulary(deck.cards)) : false;
    if (gen !== micGen) return;
    if (ok && app.words.card) host.wordsCard(app.words.card); // restarted in the middle of a card
    if (!ok) micFailed('NoModel');
    else if (!app.config.testAudio) {
      try {
        const m = await openMic((pcm, end) => host.wordsAudio(pcm, end), () => micFailed('NoMicrophone'));
        if (gen !== micGen) { m.stop(); return; } // switched off while it was opening
        mic = m; dlog({ ev: 'mic-open', label: m.label });
      } catch (e) { if (gen === micGen) { dlog({ ev: 'mic-error', name: e && e.name, message: String(e && e.message) }); micFailed('NoMicrophone'); } }
    }
  }
  setMicChip();
}

function closeMic() { micGen++; if (mic) { mic.stop(); mic = null; } }

function stopWords() {
  closeMic();
  if ((app.mic === 'on' || app.mic === 'starting') && host.wordsStop) host.wordsStop();
  app.mic = 'off'; app.micLevel = 0;
  setMicChip();
}

function setWordCard(id) { app.words.setCard(id, Date.now()); if (host.wordsCard) host.wordsCard(id); }

const speakMode = () => app.mic === 'on' || app.mic === 'starting' || app.mic === 'sim';

// M during a round: Speak <-> Silent without calibrating again (you walked into a library).
async function toggleSpeak() {
  const f = study.flow;
  if (!f || app.mode !== 'camera' || !app.source || !app.config.speech) return;
  if (!speakMode() && !speechReady()) { note('Speak mode needs its speech model first: finish the round and choose Speak on the start screen.', 5); return; }
  if (speakMode()) { stopWords(); app.answerMode = 'silent'; } else { app.answerMode = 'speak'; await startWords(app.source.kind === 'simulated'); }
  if (study.flow !== f) return;
  f.o.needWords = speakMode();
  setWordCard(study.queue.current && study.queue.current.id);
  renderModes(); renderPrivacyMini();
  if (f.state === 'ask' || f.state === 'speaking') { $('fog-label').textContent = fogText(); note(speakMode() ? '<b>Speak mode.</b> Say the answer: I listen and watch your lips.' : '<b>Silent mode.</b> The microphone is off. Mouth the answer.', 4); }
  else if (f.state === 'revealed') { renderGrade(); setPrompt(); }
}

function micFailed(name) {
  dlog({ ev: 'mic-failed', name });
  closeMic(); if (host.wordsStop) host.wordsStop();
  app.mic = 'failed'; app.micLevel = 0;
  setMicChip(); renderPrivacyMini();
  if (study.flow) study.flow.o.needWords = false; // nobody gets stuck: this round goes on by lips alone
  study.promptKey = null;
  if (app.source) banner((name === 'NoMicrophone' ? 'No microphone could be opened.' : name === 'NoModel' ? 'The speech model could not be loaded.' : 'The word check stopped.')
    + ' Out Loud goes on in Silent mode: it watches your lips, and you judge your answer.', 'info');
}

const DEAF = ' But I heard nothing: is the microphone muted?';
function onWords(msg) {
  if (msg.k === 'level') { app.micLevel = Math.max(msg.v, app.micLevel - 12); app.micPeak = Math.max(app.micPeak, msg.v); return; }
  if (msg.k === 'sound' || msg.k === 'heard') { app.micLevel = Math.max(app.micLevel, 40); app.micPeak = Math.max(app.micPeak, 40); } // some drivers report no level
  if (app.micPeak >= 8 && $('calib-say').textContent.endsWith(DEAF)) $('calib-say').textContent = $('calib-say').textContent.slice(0, -DEAF.length);
  if (msg.k === 'sound') return;
  dlog({ ev: 'words', ...msg });
  if (speechLoaded && (msg.k === 'ready' || msg.k === 'error')) speechLoaded();
  if (msg.k === 'error') speechLoad = null; // try again next time
  if (msg.k === 'listening' && app.mic === 'starting') { app.mic = 'on'; setMicChip(); }
  if (msg.k === 'error' && (app.mic === 'on' || app.mic === 'starting')) micFailed(msg.name);
  if ((msg.k === 'heard' || msg.k === 'unclear') && speakMode() && app.screen === 'study' && study.flow) wordResult(app.words.heard(msg, Date.now()));
}

// What the word check decided about one phrase.
function wordResult(r) {
  const f = study.flow;
  if (!r || !f) return;
  dlog({ ev: 'word', card: study.queue.current && study.queue.current.id, state: f.state, ...r });
  study.words[r.type] = (study.words[r.type] || 0) + 1;
  const hidden = f.state === 'ask' || f.state === 'speaking';
  if (r.type === 'right') {
    app.heardText = r.text + ' \u2713';
    if (study.busy) return;
    if (!f.heard) { f.heard = true; study.promptKey = null; if (hidden) note(`I heard <b></b>.`, 3, r.text); else { renderGrade(); setPrompt(); } }
  } else if (r.type === 'notyou' || r.type === 'nolips') {
    app.heardText = r.text + (r.type === 'notyou' ? ' (not your lips)' : ' (lips not seen)');
    if (hidden) note(r.type === 'notyou' ? "I heard the right answer, but <b>your lips weren't moving</b>. Say it yourself." : "I heard the right answer, but <b>I couldn't see your lips</b>. Face the camera and say it again.", 6);
  } else if (r.type === 'other') {
    app.heardText = r.text;
    if (hidden) note('I heard <b></b>. Not this one: try again, or press <kbd>Space</kbd>.', 5, r.text);
  } else {
    app.heardText = r.text ? `\u201c${r.text.slice(0, 40)}\u201d` : 'not the answer';
    if (hidden && r.text) note('I heard \u201c<b></b>\u201d. That isn\'t it: say just the answer, clearly.', 4, r.text.slice(0, 60));
  }
}

// A message that stays on screen for a few seconds before the usual prompt returns.
function note(html, seconds, text) {
  study.note = { html, text, until: nowS() + seconds }; study.promptKey = null;
}

function stopSource() {
  // Resolves only when every camera stopped so far is fully off, including one an earlier,
  // un-awaited stop is still shutting down.
  const prev = app.stopping;
  const now = stopSourceNow();
  const p = prev ? Promise.all([prev, now]).then(() => {}) : now;
  app.stopping = p;
  p.finally(() => { if (app.stopping === p) app.stopping = null; });
  return p;
}

async function stopSourceNow() {
  stopWords();
  const src = app.source; app.source = null;
  // A "reconnecting" note belongs to the session that is ending.
  if (app.reconnectNote && !$('banner').hidden && $('banner').textContent === app.reconnectNote) banner(null);
  app.reconnectNote = null;
  if (src) {
    const c = $('chip-source'); c.textContent = 'Turning the camera off...'; c.className = 'chip';
    try { await src.stop(); } catch (e) { console.warn(e); }
  }
  $('calib-video').srcObject = null; $('study-video').srcObject = null;
  app.points = null;
  setSourceChip();
}

// ---- home --------------------------------------------------------------------------------
function renderDecks() {
  const list = $('deck-list');
  list.textContent = '';
  const now = Date.now();
  for (const d of app.decks) {
    const c = countDue(d, app.progress, now);
    const row = document.createElement('label');
    row.className = 'deck' + (d.id === app.deckId ? ' selected' : '');
    row.innerHTML = `<input type="radio" name="deck"><div><div class="deck-title"></div><div class="deck-about"></div></div><div class="deck-count"></div>`;
    row.querySelector('input').checked = d.id === app.deckId;
    row.querySelector('.deck-title').textContent = d.title;
    row.querySelector('.deck-about').textContent = (d.about || `${d.cards.length} cards`) + (d.skipped ? ` · ${d.skipped} line${d.skipped === 1 ? '' : 's'} skipped (no "question | answer")` : '');
    row.querySelector('.deck-count').innerHTML = `<b>${c.due}</b> due · <b>${c.fresh}</b> new<br>${c.total} cards`;
    row.addEventListener('click', () => { app.deckId = d.id; renderDecks(); });
    row.querySelector('input').addEventListener('change', () => { app.deckId = d.id; renderDecks(); }); // arrow keys
    list.appendChild(row);
  }
}

// Load the speech model while the start screen is up (no microphone involved), so that it is not
// competing with the face model for the processor later.
let speechLoad = null, speechLoaded = null;
function loadSpeech() {
  if (speechLoad || app.config.web || !app.config.speechReady || app.answerMode !== 'speak' || !host.wordsLoad) return speechLoad;
  speechLoad = new Promise((done) => { speechLoaded = done; setTimeout(done, 20000); });
  host.wordsLoad();
  return speechLoad;
}

const speechReady = () => !!app.config.web || !!app.config.speechReady;

// Speak mode's model is fetched once, when this button is pressed, and never otherwise.
async function downloadSpeech() {
  const b = $('btn-camera');
  app.downloading = true; b.disabled = true; b.textContent = 'Downloading... 0%'; banner(null);
  const r = await host.speechDownload();
  app.downloading = false; b.disabled = false; app.config.speechReady = r.ok;
  if (!r.ok) banner(`The speech model could not be downloaded (${r.message}). Check the internet and try again, or choose Silent.`);
  renderModes(); renderConsent();
}

function renderModes() {
  const speak = app.answerMode === 'speak', web = !!app.config.web;
  for (const m of ['speak', 'silent']) {
    $('mode-' + m).classList.toggle('selected', app.answerMode === m);
    $('mode-' + m).querySelector('input').checked = app.answerMode === m;
  }
  $('mode-speak').classList.toggle('unavailable', !app.config.speech);
  $('mode-speak').querySelector('input').disabled = !app.config.speech;
  if (!app.downloading) $('btn-camera').textContent = speak ? (speechReady() ? 'Turn on camera and microphone' : `Download the speech model (${app.config.speechMB} MB, once)`) : 'Turn on camera and calibrate';
  $('consent-mic').innerHTML = web ? '<b>Microphone:</b> this browser preview never opens it.'
    : speak ? '<b>Microphone, because you chose Speak.</b> A small speech model on this computer checks what it hears against the card\'s answer. Sound is never recorded, saved or sent. Choose Silent to keep the microphone off.'
      : `<b>The microphone stays off</b> in Silent mode. Speaking is read from your lips.`;
  $('calib-mode').innerHTML = speak ? '<b>I watch your lips and listen for the answer.</b> Both have to agree, so move your mouth clearly and speak up.'
    : "<b>I watch your lips. I don't listen.</b> The microphone is off, so what counts is moving your mouth clearly.";
}

function renderConsent() {
  loadSpeech();
  const cfg = app.config;
  $('consent-telemetry').textContent = cfg.telemetry ? 'ON (you set TELEMETRY=on)' : 'off';
  const cam = $('btn-camera'), sim = $('btn-sim'), note = $('consent-note');
  $('consent-log').hidden = !cfg.practiceLog;
  renderModes();
  if (cfg.web) {
    cam.hidden = true; sim.hidden = false;
    note.textContent = 'Browser preview: no camera and no SDK here. Run the desktop app (npm start) for live SmartSpectra signals.';
  } else if (!cfg.hasKey) {
    cam.disabled = true; sim.hidden = false;
    note.textContent = 'No Presage API key yet. Copy .env.example to .env, paste your key after PRESAGE_API_KEY=, and restart. Until then you can try the simulator.';
  } else if (cfg.simulate) {
    sim.hidden = false;
    note.textContent = 'SIMULATE=1 is set in .env, so the simulator button is shown as well.';
  } else {
    note.textContent = cfg.lite ? 'Lite mode (LITE=1): smiles are read from mouth shape instead of the expression model.' : '';
  }
}

// ---- calibration -------------------------------------------------------------------------
const calib = {
  active: false, phase: -1, phaseStart: 0, data: null, waitingSince: 0, timer: null,
  windows: [], seen: -Infinity, finishSince: null,
  // Sorted by when the camera saw it: a late reading of you counting still belongs to "count".
  sample(seen) {
    this.seen = seen;
    // skip the first moments of a phase: people need time to react, and movement to settle
    const w = this.windows.find((x) => seen >= x.start + 0.7 && seen < x.end);
    if (w) this.data.add(w.id, { ...app.signal.snapshot(), at: seen });
    if (this.phase === CHECK && app.signal.mouth != null) {
      this.mouthMax = Math.max(this.mouthMax, app.signal.mouth);
      if (app.signal.mouth >= (app.config.testVideo ? 0.03 : MOUTH_OPEN)) this.openSeen++;
    }
  },
};
const CHECK = -2; // calib.phase while waiting for "open your mouth wide"
const STEP_MAX_S = { quiet: 14, speak: 18 };

function resetCalibration() {
  calib.phase = -1; calib.data = new Calibration(); calib.windows = []; calib.seen = -Infinity; calib.finishSince = null;
  calib.mouthMax = 0; calib.openSeen = 0; calib.checkSince = null; calib.faceSince = null; calib.waitingSince = nowS();
}

function calibButton(label, fn) {
  if ([...$('calib-actions').children].some((b) => b.textContent === label)) return;
  const b = document.createElement('button'); b.className = 'secondary'; b.type = 'button'; b.textContent = label; b.onclick = fn;
  $('calib-actions').prepend(b);
}

// No timer: this step ends when the camera has really seen the mouth open.
function mouthCheckTick(t) {
  const say = (s) => { if ($('calib-say').textContent !== s) $('calib-say').textContent = s; };
  if (calib.openSeen >= 3) {
    dlog({ ev: 'mouth-check', ok: true, took: +(t - calib.checkSince).toFixed(1), max: +calib.mouthMax.toFixed(3) });
    for (const b of [...$('calib-actions').children]) if (b.textContent === 'Skip this check') b.remove();
    startPhase(0, t);
  } else if (t - calib.checkSince > 10) {
    if (!calib.checkHelp) { calib.checkHelp = true; dlog({ ev: 'mouth-check', ok: false, max: +calib.mouthMax.toFixed(3) }); }
    say(`I see your face, but your mouth still looks closed to me. Wipe the camera lens, put light on your face, and face the camera straight. ${app.posture ? app.posture + ' ' : ''}Then open your mouth wide.`);
    if (speakMode()) calibButton('Continue by sound only', () => { dlog({ ev: 'mouth-check', soundOnly: true }); startSoundOnly(); });
    calibButton('Skip this check', () => { dlog({ ev: 'mouth-check', skipped: true }); for (const b of [...$('calib-actions').children]) if (b.textContent === 'Skip this check') b.remove(); if (calib.phase === CHECK) startPhase(0, nowS()); });
  } else if (t - calib.checkSince > 4 && app.posture) say(`${app.posture} Then open your mouth wide, like "aah".`);
  else say('First, open your mouth wide, like "aah". No hurry: I move on when I see it. The mouth in the picture should open too.');
}

// The microphone still checks the words; the camera still reads the smile.
function startSoundOnly() {
  if (!calib.active) return;
  calib.active = false;
  app.soundOnly = true; app.words.o.soundOnly = true;
  app.calibration = { thresholds: { ...STANDARD }, standard: true };
  app.smileOff = !!app.config.lite;
  app.signal.setThresholds(app.calibration.thresholds);
  startStudy('camera');
}

function renderPhases() {
  const ol = $('phases');
  ol.textContent = '';
  PHASES.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = i < calib.phase ? 'done' : i === calib.phase ? 'active' : '';
    li.innerHTML = '<div class="fill"></div><span></span>';
    li.querySelector('span').textContent = `${i + 1}. ${p.id === 'quiet' ? 'Stay quiet' : p.id === 'speak' ? 'Count, lips moving' : 'Smile'} (${p.seconds}s)`;
    ol.appendChild(li);
  });
}

async function beginCalibration(kind, forceBrowser = false) {
  if (!forceBrowser) banner(null);
  show('calib');
  $('calib-actions').innerHTML = '<button class="ghost" id="btn-calib-cancel" type="button">Cancel</button>';
  $('btn-calib-cancel').onclick = cancelCalibration;
  $('calib-say').textContent = 'Starting the camera and connecting to Presage. The first start loads the face models and can take 20 seconds on slow internet...';
  // Calibration only starts listening once the new source is running: while the old one shuts
  // down, its last packets would otherwise start the calibration clock with no face to measure.
  setWordCard(null);
  calib.active = false; resetCalibration(); app.soundOnly = false; app.words.o.soundOnly = false;
  renderPhases();
  if (kind !== 'sim' && app.answerMode === 'speak' && loadSpeech()) { await speechLoad; if (app.screen !== 'calib') return; }
  const ok = await startSource(kind, forceBrowser);
  if (ok === 'stale') return;
  if (!ok) { show('home'); return; }
  if (app.screen !== 'calib') { await stopSource(); return; } // cancelled while the camera was starting
  calib.active = true; calib.waitingSince = nowS(); calib.faceSince = null;
  app.mode = 'camera';
  $('calib-say').textContent = 'Waiting for the first face measurements (the SDK warms up for a few seconds)...';
}

function startPhase(i, t) {
  dlog({ ev: 'phase', id: PHASES[i].id });
  const p = PHASES[i], start = t + LEAD_S;
  calib.phase = i; calib.phaseStart = start;
  calib.windows.push({ id: p.id, start, end: start + p.seconds });
  renderPhases();
}

function calibTick() {
  if (!calib.active) return;
  const t = nowS();
  if (calib.phase === -1) {
    // start once the face has been seen for a moment
    // and, for up to 10 s, once the readings have caught up (loading the models slows the start)
    if (calib.faceSince == null && fresh() && app.signal.face) calib.faceSince = t;
    if (fresh() && app.signal.face && (app.lag < 0.8 || t - calib.faceSince > 10)) { calib.phase = CHECK; calib.checkSince = t; calib.checkHelp = false; }
    else if (t - calib.waitingSince > 25) $('calib-say').textContent = 'Still no face measurements. Check the hint on the camera picture, light and distance.';
    return;
  }
  if (calib.phase === CHECK) { mouthCheckTick(t); return; }
  if (calib.phase >= PHASES.length) {
    // all prompts shown: wait for late readings of the last phase, but never more than 6 s
    if (calib.seen >= calib.windows[calib.windows.length - 1].end - 0.1 || t - calib.finishSince > 6) finishCalibration();
    return;
  }
  const p = PHASES[calib.phase];
  if (t < calib.phaseStart) { // get ready
    const text = `Get ready to ${p.next}. Starting in ${Math.ceil(calib.phaseStart - t)}`;
    if ($('calib-say').textContent !== text) $('calib-say').textContent = text;
    return;
  }
  const w = calib.windows[calib.windows.length - 1];
  const longer = () => w.end - w.start > p.seconds + 0.5; // the step was extended
  const met = p.id === 'speak' ? calib.data.sawLips(longer() ? 0.4 : 0.75) : p.id === 'quiet' ? calib.data.wasStill() : true;
  if (!met && t >= w.end - 0.1 && w.end - w.start < STEP_MAX_S[p.id]) {
    w.end += 1; // keep going until the lips were still / were seen moving; judge only the latest part
    calib.data.keepFrom(p.id, w.end - p.seconds);
  }
  const say = p.id === 'quiet' && longer() ? 'Your lips are still moving. Close your mouth and relax: counting comes next.'
    : p.id === 'speak' && longer() && !calib.data.sawLips() ? "I don't see your lips moving yet. Keep counting, and open your mouth wider on each number." : p.say;
  if ($('calib-say').textContent !== say) $('calib-say').textContent = say;
  const frac = Math.min(1, (t - calib.phaseStart) / (w.end - w.start));
  const li = $('phases').children[calib.phase];
  if (li) li.querySelector('.fill').style.width = (frac * 100).toFixed(1) + '%';
  if (frac >= 1) {
    if (calib.phase + 1 < PHASES.length) startPhase(calib.phase + 1, t);
    else { calib.phase++; renderPhases(); calib.finishSince = t; $('calib-say').textContent = 'Got it. Checking what I saw...'; }
  }
}

function finishCalibration() {
  calib.active = false;
  const r = calib.data.result();
  console.log('[outloud] calibration', JSON.stringify(r));
  dlog({ ev: 'calibration', lag: +app.lag.toFixed(2), waited: +(nowS() - calib.finishSince).toFixed(1), samples: Object.fromEntries(Object.entries(calib.data.data).map(([k, v]) => [k, v.length])), ok: r.ok, problems: r.problems, thresholds: r.thresholds, stats: r.stats, check: r.check, counts: app.signal.counts });
  app.calibration = r;
  const acts = $('calib-actions');
  acts.textContent = '';
  const btn = (label, cls, fn) => { const b = document.createElement('button'); b.className = cls; b.type = 'button'; b.textContent = label; b.onclick = fn; acts.appendChild(b); return b; };
  if (!r.ok) {
    // The camera goes off while the screen waits for you; "Try again" turns it back on.
    const kindNow = app.source && app.source.kind === 'simulated' ? 'sim' : 'live';
    stopSource();
    // On a busy laptop the camera can deliver too few frames: say that, not "your face".
    const slow = app.fpsIn != null && +app.fpsIn < 12 && kindNow === 'live';
    $('calib-say').textContent = r.problems.includes('moved')
      ? 'Your lips were moving during the quiet part, so I could not learn the difference. Keep your mouth relaxed and closed during step 1, and count only in step 2.'
      : r.problems.includes('face')
      ? (slow ? `${+app.fpsIn < 1 ? 'Almost no camera frames' : `Only about ${Math.round(+app.fpsIn)} camera frames a second`} reached SmartSpectra, so it kept losing your face. Close other apps and plug in the charger, then try again.`
        : 'I lost your face during calibration. Check the light and distance, then try again.')
      : "I couldn't see your lips move clearly while you counted. Only movement counts in this step: face the camera straight, at eye height and about an arm's length away, light on your face, and open your mouth as you count.";
    // The face was visible: don't trap anyone in a retry loop. Standard settings work for most faces.
    if (!r.problems.includes('face')) {
      $('calib-say').textContent += ' Or carry on with standard settings.';
      btn('Start with standard settings', 'primary', async () => {
        app.calibration = { ...r, thresholds: { ...STANDARD }, standard: true };
        app.smileOff = !!app.config.lite && kindNow === 'live';
        $('calib-say').textContent = 'Turning the camera back on...'; acts.textContent = '';
        const ok = await startSource(kindNow);
        if (ok === 'stale') return;
        if (!ok) { show('home'); return; }
        app.signal.setThresholds(app.calibration.thresholds);
        dlog({ ev: 'standard-settings' });
        startStudy('camera');
      }).focus();
    }
    btn('Try again', r.problems.includes('face') ? 'primary' : 'secondary', () => beginCalibration(kindNow));
    btn('Study with keys only', 'ghost', async () => { await stopSource(); startStudy('keys'); });
    return;
  }
  app.signal.setThresholds(r.thresholds);
  app.smileOff = r.problems.includes('smile');
  const pct = (x) => Math.round(x * 100) + '%';
  const check = r.check ? ` Self-check: your counting read as speech ${pct(r.check.speakHit)} of the time, sitting quietly ${pct(r.check.quietFalse)}.` : '';
  dlog({ ev: 'mic-check', mic: app.mic, peak: app.micPeak });
  const deaf = app.mic === 'on' && app.micPeak < 8 ? DEAF : '';
  $('calib-say').textContent = (app.smileOff
    ? 'Lips: got it. Smiles were hard to tell apart, so grade with Y / N after each reveal.'
    : 'All set. Say each answer, then smile if you were right.') + check + deaf;
  btn('Start studying', 'primary', () => startStudy('camera')).focus();
  btn('Redo calibration', 'ghost', () => beginCalibration(app.source && app.source.kind === 'simulated' ? 'sim' : 'live'));
}

function failCalibration(why) {
  calib.active = false;
  stopSource();
  dlog({ ev: 'calibration', ok: false, problems: ['sdk'], why, counts: app.signal.counts });
  $('calib-say').textContent = why;
  const acts = $('calib-actions');
  acts.textContent = '';
  const btn = (label, cls, fn) => { const b = document.createElement('button'); b.className = cls; b.type = 'button'; b.textContent = label; b.onclick = fn; acts.appendChild(b); return b; };
  btn('Try again', 'primary', () => beginCalibration('live')).focus();
  btn('Study with keys only', 'ghost', async () => { await stopSource(); startStudy('keys'); });
}

async function cancelCalibration() {
  calib.active = false;
  cancelStarts();
  await stopSource();
  show('home');
}

// ---- study ---------------------------------------------------------------------------------
const study = { queue: null, flow: null, deck: null, busy: false, cardStart: 0, results: [], timers: [], free: false, ended: true };

function currentDeck() { return app.decks.find((d) => d.id === app.deckId) || app.decks[0]; }

function startStudy(mode) {
  app.mode = mode;
  const deck = currentDeck();
  if (!deck) { banner('No decks found in the decks folder.'); show('home'); return; }
  let cards = buildSession(deck, app.progress, Date.now(), SESSION_SIZE);
  // Nothing due: free practice. Those answers do not move any card's schedule, or one evening
  // of "Another round" would push every card 16 days away.
  study.free = !cards.length;
  if (study.free) cards = deck.cards.slice(0, SESSION_SIZE);
  study.deck = deck;
  study.timers.forEach(clearTimeout); study.timers = []; study.pending = null;
  study.ended = false;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  study.queue = new SessionQueue(cards);
  study.results = cards.map(() => null);
  study.flow = new CardFlow({ ...(app.smileOff || mode !== 'camera' ? { gradeWindowS: Infinity } : {}), needWords: mode === 'camera' && speakMode() });
  study.words = {}; study.note = null; app.heardText = '';
  study.speech = { frames: 0, lips: 0, flag: 0 };   // which signal saw you answering
  study.reveals = { auto: 0, manual: 0 };
  study.grades = { smile: 0, timeout: 0, keys: 0 };
  $('topbar-mid').textContent = deck.title;
  show('study');
  renderPrivacyMini();
  showCard();
}

function renderDots() {
  const q = study.queue;
  const dots = $('dots');
  dots.textContent = '';
  for (const d of q.done) { const i = document.createElement('i'); i.className = d.got ? 'got' : 'again'; dots.appendChild(i); }
  q.queue.forEach((_, k) => { const i = document.createElement('i'); if (k === 0) i.className = 'cur'; dots.appendChild(i); });
}

const fogText = () => (app.mode !== 'camera' ? 'Answer out loud, then press Space' : speakMode() ? (app.soundOnly ? "Say it: I'm listening" : "Say it: I'm listening and watching your lips") : "Say or mouth it: I'm watching your lips");
function showCard() {
  if (!study.flow || study.ended) return;
  const card = study.queue.current;
  if (!card) { endStudy(); return; }
  const el = $('card');
  el.className = 'card enter';
  $('card-q').textContent = card.q;
  $('card-answer').textContent = card.a;
  $('fog-label').textContent = fogText();
  $('grade').hidden = true;
  $('stamp').textContent = '';
  study.flow.begin(nowS());
  setWordCard(card.id);
  study.busy = false;
  study.cardStart = nowS(); study.promptKey = null; study.note = null;
  renderDots();
  setPrompt();
  requestAnimationFrame(() => requestAnimationFrame(() => { el.className = 'card'; }));
}

function setPrompt() {
  const f = study.flow, p = $('prompt');
  if (!f) return;
  if (study.note && nowS() < study.note.until && (f.state === 'ask' || f.state === 'speaking')) {
    p.innerHTML = study.note.html;
    if (study.note.text) p.querySelector('b').textContent = `\u201c${study.note.text}\u201d`;
    return;
  }
  if (f.state === 'ask') {
    const long = nowS() - study.cardStart > 8;
    p.innerHTML = app.mode === 'camera'
      ? (app.weak ? `<b>${app.weak}.</b> Press <kbd>Space</kbd> to show the answer.`
        : long ? 'Take your time. Move your lips clearly when you answer, or press <kbd>Space</kbd> to show it.'
          : speakMode() ? (app.soundOnly ? '<b>Say the answer.</b> Going by sound only: I can\'t read your lips here. <kbd>Space</kbd> shows it any time.' : '<b>Say the answer.</b> The card opens when I hear it from your lips. <kbd>Space</kbd> shows it any time.')
            : '<b>Move your lips</b> as you answer. I watch, I can\'t hear. <kbd>Space</kbd> shows the answer any time.')
      : 'Say your answer, then press <kbd>Space</kbd>.';
  } else if (f.state === 'speaking') p.innerHTML = app.weak ? `<b>${app.weak}.</b> Press <kbd>Space</kbd> to show the answer.` : f.o.needWords ? 'I can see you talking. <b>Listening for the answer...</b>' : 'I can see you answering... <b>stop when you are done</b>.';
  else if (f.state === 'revealed' && f.o.needWords) p.innerHTML = f.heard ? `I heard the right answer${app.soundOnly ? '' : ', and your lips said it'}. <b>${app.smileOff ? 'Well done!' : 'Smile!'}</b>`
    : 'I didn\'t hear the answer, so a smile won\'t count. <kbd>Y</kbd> if you did say it.';
  else if (f.state === 'revealed') p.innerHTML = f.spokenFirst ? 'You answered first. I can\'t check your words: were you right?' : 'Revealed. Were you right?';
  else p.textContent = '';
}

// What to do now that the answer is visible. In Speak mode a smile needs the heard answer first.
function renderGrade() {
  const f = study.flow, unheard = f.o.needWords && !f.heard;
  const auto = app.mode === 'camera' && !app.smileOff && !unheard;
  $('grade-title').textContent = auto ? 'Smile if you got it' : unheard ? 'Did you say it?' : 'Did you get it?';
  $('grade-sub').innerHTML = auto ? 'take your time · no smile in 12 s = see it again soon · or <kbd>Y</kbd> / <kbd>N</kbd>' : '<kbd>Y</kbd> got it · <kbd>N</kbd> again';
  $('ring-time').style.display = Number.isFinite(f.o.gradeWindowS) ? '' : 'none';
}

function onFlowEvent(ev, byCamera = false) {
  const el = $('card');
  if (ev === 'armed') { el.classList.add('armed'); $('fog-label').textContent = study.flow.o.needWords ? 'Listening... say the answer' : 'Answering... stop when you are done'; setPrompt(); }
  if (ev === 'revealed') {
    el.classList.remove('armed'); el.classList.add('revealed');
    $('grade').hidden = false;
    renderGrade();
    setPrompt();
  }
  if (ev === 'smiled') {
    el.classList.remove('armed'); $('fog-label').textContent = fogText();
    note('That looked like a smile. <b>Say the answer</b> first.', 4);
  }
  if (ev === 'unheard') { // lips moved, but the right words never came: the card stays shut
    study.words.unheard = (study.words.unheard || 0) + 1;
    el.classList.remove('armed'); $('fog-label').textContent = fogText();
    if (!study.note || nowS() > study.note.until - 1) note("I saw you talking, but <b>I didn't hear the answer</b>. Say it again clearly, or press <kbd>Space</kbd>.", 6);
  }
  if (ev === 'got' || ev === 'again') finishCard(ev === 'got', byCamera);
}

async function finishCard(got, byCamera) {
  if (study.busy) return;
  study.busy = true;
  const card = study.queue.current;
  const el = $('card');
  $('stamp').textContent = got ? 'GOT IT' : 'AGAIN';
  el.classList.add(got ? 'got' : 'again');
  $('grade').hidden = true;
  $('prompt').textContent = '';
  // Out Loud knows that you answered, not what you said. A grin at a wrong answer can be taken
  // back with N (or a missed smile with Y) until the card has left.
  const spokenFirst = study.flow.spokenFirst;
  study.pending = { got, commit() {
    study.pending = null;
    if (!study.free) {
      app.progress = grade(app.progress, study.deck.id, card.id, this.got, Date.now());
      host.saveProgress(app.progress).catch((e) => console.warn('save failed', e));
    }
    study.queue.answer(this.got, spokenFirst);
  } };
  if (byCamera) $('prompt').innerHTML = got ? 'Smiled by accident? <kbd>N</kbd> takes it back.' : 'Had it right? <kbd>Y</kbd> takes it back.';
  const stay = byCamera ? 3000 : 1000; // time to read the answer and to take the grade back
  study.timers.push(setTimeout(() => {
    const p = study.pending; if (!p) return;
    p.commit(); $('prompt').textContent = '';
    el.classList.add(p.got ? 'leave-right' : 'leave-left');
  }, stay));
  study.timers.push(setTimeout(showCard, stay + 500));
}

function changeGrade(got) {
  const p = study.pending;
  if (!p || p.got === got) return;
  p.got = got;
  study.grades.changed = (study.grades.changed || 0) + 1;
  const el = $('card');
  el.classList.remove('got', 'again'); el.classList.add(got ? 'got' : 'again');
  $('stamp').textContent = got ? 'GOT IT' : 'AGAIN';
  $('prompt').textContent = got ? 'Changed to "got it".' : 'Changed: this card comes back later.';
}

// One reading moves the card. Runs for every packet, in capture time.
function studyStep(t) {
  const f = study.flow;
  if (app.screen !== 'study' || app.mode !== 'camera' || !f || study.busy) return;
  if ($('privacy').open) { f.lastNow = nowS(); return; } // the round waits behind the dialog
  app.maxLag = Math.max(app.maxLag || 0, app.lag);
  const sig = app.signal.snapshot();
  if ((f.state === 'ask' || f.state === 'speaking') && sig.speaking) {
    study.speech.frames++; if (sig.byLips) study.speech.lips++; if (sig.byFlag) study.speech.flag++;
  }
  const ev = f.tick(t, sig);
  // Show that the end of the answer was noticed, so nobody reaches for Space too soon.
  if (!ev && f.state === 'speaking') {
    const label = f.heard ? 'Got it, revealing...' : f.o.needWords ? 'Listening... say the answer' : f.quiet > 0.25 ? 'Got it, revealing...' : 'Answering... stop when you are done';
    if ($('fog-label').textContent !== label) $('fog-label').textContent = label;
  }
  if (ev === 'revealed') { study.reveals.auto++; f.revealedAt = f.lastNow = nowS(); } // the answer is visible from now on
  if (ev) dlog({ ev: 'card', what: ev, act: +sig.activity.toFixed(3), happy: sig.happy, width: sig.width && +sig.width.toFixed(3), lips: sig.byLips, flag: sig.byFlag });
  if (ev === 'got') study.grades.smile++;
  if (ev === 'again') study.grades.timeout++;
  if (ev) onFlowEvent(ev, true);
}

// The clock on screen: prompts and rings, 20 times a second.
function studyTick(t) {
  const f = study.flow;
  if (f && speakMode()) wordResult(app.words.tick(Date.now()));
  if (!f || study.busy) return;
  if (app.mode !== 'camera') f.lastNow = t;
  const promptKey = `${f.state}|${app.mode === 'camera' ? app.weak || '' : ''}|${t - study.cardStart > 8}|${study.note && t < study.note.until ? study.note.until : ''}`;
  if ((f.state === 'ask' || f.state === 'speaking') && study.promptKey !== promptKey) { study.promptKey = promptKey; setPrompt(); }
  if (f.state === 'revealed') {
    const total = f.o.gradeWindowS;
    if (Number.isFinite(total)) $('ring-time').style.strokeDashoffset = (175.9 * (1 - f.gradeRemaining() / total)).toFixed(1);
    $('ring-smile').style.strokeDashoffset = (138.2 * (1 - f.smileProgress(t))).toFixed(1);
  }
}

async function endStudy() {
  if (study.ended) return;
  study.ended = true;
  study.timers.forEach(clearTimeout); study.timers = [];
  if (study.pending) study.pending.commit(); // a grade still on screen counts
  const s = study.queue.summary();
  dlog({ ev: 'round', summary: s, speech: study.speech, words: study.words, reveals: study.reveals, grades: study.grades, counts: app.signal.counts, insights: app.insightPackets, maxLag: +(app.maxLag || 0).toFixed(2) });
  study.flowNeededWords = !!(study.flow && study.flow.o.needWords);
  study.flow = null;
  // the camera goes off at the end of every round
  app.lastKind = app.source ? (app.source.kind === 'simulated' ? 'sim' : 'live') : null;
  stopSource();
  const left = study.queue.remaining;
  $('sum-title').textContent = left ? `Round ended early. ${left} card${left === 1 ? '' : 's'} still in the pile.`
    : s.missed ? 'Round done. A few to revisit.' : (s.cards ? 'Round done. Clean sweep.' : 'Round ended.');
  $('sum-stats').innerHTML = '';
  const stat = (n, label) => { const d = document.createElement('div'); d.innerHTML = '<b></b><span></span>'; d.querySelector('b').textContent = n; d.querySelector('span').textContent = label; $('sum-stats').appendChild(d); };
  stat(s.cards, (s.cards === 1 ? 'card' : 'cards') + (left ? ' finished' : ''));
  stat(s.firstTry, 'right first time');
  stat(s.later, 'right on a retry');
  stat(app.mode === 'camera' ? `${s.spoken}/${s.cards}` : '-', 'said before seeing');
  const list = $('sum-list');
  list.textContent = '';
  if (app.mode === 'camera') {
    // How the camera did this round, in plain numbers (Out Loud scores itself).
    const sp = study.speech, rv = study.reveals, gr = study.grades;
    const pct = (a, b) => (b ? Math.round((100 * a) / b) + '%' : '-');
    const p = document.createElement('p'); p.className = 'small muted';
    p.textContent = `How the camera did: ${rv.auto} of ${rv.auto + rv.manual} answers opened by themselves when you stopped talking` +
      ` (${rv.manual} needed Space). While you answered, lip movement saw you speaking ${pct(sp.lips, sp.frames)} of the time` +
      ` and the SDK's talking flag ${pct(sp.flag, sp.frames)}. Grades: ${gr.smile} by smile, ${gr.timeout} by timeout, ${gr.keys} by key${gr.changed ? `, ${gr.changed} changed by you` : ''}.`;
    if (s.cards && study.flowNeededWords) p.textContent += `${app.soundOnly ? ' Sound only: lips were not checked.' : ''} Right answers heard${app.soundOnly ? '' : ' from your lips'}: ${study.words.right || 0}. Talking without the right answer: ${study.words.unheard || 0}.` +
      (study.words.notyou ? ` Refused because your lips weren't moving: ${study.words.notyou}.` : '');
    list.appendChild(p);
  }
  if (study.free) {
    const p = document.createElement('p'); p.className = 'small muted';
    p.textContent = 'Free practice: nothing in this deck was due, so these answers did not change when any card comes back.';
    list.appendChild(p);
  }
  // Cards you missed, including ones still waiting in the pile when you ended the round.
  const missed = study.queue.done.filter((d) => !d.got || d.tries > 1).concat(study.queue.queue.filter((x) => x.tries > 0));
  if (missed.length) {
    const h = document.createElement('h2'); h.textContent = 'Worth another look'; list.appendChild(h);
    for (const d of missed) { const r = document.createElement('div'); r.className = 'revisit'; r.textContent = `${d.card.q} → ${d.card.a}`; list.appendChild(r); }
  }
  show('summary');
}

// ---- meters ------------------------------------------------------------------------------
function drawLips(canvasId, t) {
  const c = $(canvasId);
  if (!c || c.offsetParent === null) return;
  const ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  ctx.clearRect(0, 0, W, H);
  const thr = app.signal.opts.speakActivity;
  const top = Math.max(thr * 2.5, 0.2);
  const y = (v) => H - 3 - Math.min(1, v / top) * (H - 6);
  ctx.strokeStyle = '#5a5270'; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(0, y(thr)); ctx.lineTo(W, y(thr)); ctx.stroke(); ctx.setLineDash([]);
  const pts = app.lipTrace;
  ctx.lineWidth = 2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    ctx.strokeStyle = b.speaking ? '#ff7a59' : '#8f86a3';
    ctx.beginPath();
    ctx.moveTo(W - (t - a.t) / 4 * W, y(a.v));
    ctx.lineTo(W - (t - b.t) / 4 * W, y(b.v));
    ctx.stroke();
  }
}

function renderMeters(t, sig) {
  app.lipTrace.push({ t, v: sig.face ? sig.activity : 0, speaking: sig.speaking });
  while (app.lipTrace.length && app.lipTrace[0].t < t - 4) app.lipTrace.shift();
  const smilePct = sig.happy != null ? sig.happy
    : (app.signal.opts.smileWidth && sig.width ? Math.min(100, 50 * sig.width / app.signal.opts.smileWidth) : 0);
  for (const id of ['calib-smile', 'study-smile']) {
    const bar = $(id);
    bar.style.width = (sig.face ? smilePct : 0).toFixed(0) + '%';
    bar.style.background = sig.smiling ? '#3fbf86' : '#6d6582';
  }
  for (const id of ['calib-mic', 'study-mic']) $(id).style.width = Math.min(100, app.micLevel * 2) + '%';
  if ($('mic-heard').textContent !== (app.heardText || 'listening...')) $('mic-heard').textContent = app.heardText || 'listening...';
  $('dot-talk').className = 'dot' + (fresh() && sig.talking ? ' on' : '');
  drawLips(app.screen === 'calib' ? 'calib-lips' : 'study-lips', t);
  if (app.previewMode === 'points') drawPoints(app.screen === 'calib' ? 'calib-points' : 'study-points');
  const hint = hintText();
  for (const id of ['calib-hint', 'study-hint']) { $(id).textContent = hint; $(id).className = 'cam-hint' + (app.validation && !app.validation.ok ? ' warn' : ''); }
  if (app.source) {
    const c = app.signal.counts;
    $('sig-source').textContent = `${app.source.kind === 'simulated' ? 'SIMULATED' : 'SDK ' + (app.source.version || '')} · ${c.landmarks} faces · ${c.talking} talking · ${c.expressions} smiles`;
  } else {
    $('sig-source').textContent = app.mode === 'keys' ? 'Keys-only mode: camera off' : 'Signals: none';
  }
  if (!$('debug').hidden) {
    const o = app.signal.opts;
    $('debug').textContent = [
      `lip activity  ${sig.activity.toFixed(3)} / speak ≥ ${o.speakActivity.toFixed(3)}`,
      `mouth gap     ${sig.mouth == null ? '-' : sig.mouth.toFixed(3)}`,
      `mouth width   ${sig.width == null ? '-' : sig.width.toFixed(3)} / smile ≥ ${o.smileWidth == null ? '-' : o.smileWidth.toFixed(3)}`,
      `HAPPY         ${sig.happy == null ? '-' : sig.happy.toFixed(0)} / smile ≥ ${o.smileHappy.toFixed(0)}`,
      `talking flag  ${sig.talking}   speaking ${sig.speaking}   smiling ${sig.smiling}`,
      `flow          ${study.flow ? study.flow.state : '-'}`,
      app.source && app.source.camera ? `camera        ${app.source.camera.width}x${app.source.camera.height} @ ${app.source.camera.fps} fps · SDK took ${app.fpsIn || '-'}/s, dropped ${app.dropIn || '-'}/s · lag ${app.lag.toFixed(1)} s` : '',
      app.calibration ? `calib         ${JSON.stringify(app.calibration.stats, (k, v) => typeof v === 'number' ? +v.toFixed(3) : v)}` : '',
    ].join('\n');
  }
}

function renderPrivacyMini() {
  const live = app.source && app.source.kind === 'live';
  $('privacy-mini').innerHTML =
    (speakMode() ? `<b>Sound:</b> ${app.mic === 'sim' ? 'simulated, no microphone' : 'checked on this computer; not saved'}<br>` : '') +
    `<b>Video:</b> ${!app.source ? 'camera off' : app.source.native ? 'straight into the SDK on this computer, never to this window; not saved' : 'analysed on this computer, not saved'}<br>` +
    `<b>SDK telemetry:</b> ${app.config && app.config.telemetry ? 'on (TELEMETRY=on)' : 'off'}<br>` +
    `<b>AI insight packets:</b> ${live ? app.insightPackets : 0} (never requested)`;
}

function renderPrivacyDialog() {
  const tel = app.config.telemetry;
  const items = [
    '<b>Camera.</b> Turns on only after you press "Turn on camera" and off when you finish the round, go back, or close the app. The microphone is separate: see below.',
    `<b>Microphone.</b> Off, unless you choose Speak; every other request for it is refused. While the camera is on, a small speech model (Moonshine) in a background process on this computer checks each phrase against the card\'s answer. The sound stays in memory for a few seconds and is then forgotten: nothing is recorded, saved or sent.`,
    (nativeAllowed()
      ? '<b>On-device analysis.</b> The Presage SmartSpectra SDK runs in a background process on this computer and opens the webcam itself, so frames go from the camera straight into the SDK and this window never receives video. The preview shows the face points the SDK found, not your picture.'
      : '<b>On-device analysis.</b> This run uses the window camera (CAMERA=browser, or the background camera could not open): the window opens the camera, shows your live picture and passes the frames to the Presage SmartSpectra SDK on this computer. Nothing leaves the computer and nothing is saved.') +
      ' Out Loud requests only face landmarks, the talking flag and expressions. It does not request pulse, breathing or HRV.',
    '<b>What Out Loud keeps in memory.</b> Each set of face points is reduced at once to two numbers (lip gap, mouth width) and dropped; only the newest set is held, to draw the preview. The last 4 seconds of lip movement are kept for the meter. Calibration thresholds live in memory and vanish when the app closes.',
    ...(app.config.practiceLog ? ['<b>The practice log is on</b> (PRACTICE_LOG=1 or npm run practice). This run also writes to the app\'s logs folder: lip and jaw movement, face size, smile score, frame rate, sound level, the words the word check heard, and when each card opened. No images, no sound and no face points. Delete it any time.'] : []),
    `<b>What is saved to disk.</b> ${app.config.practiceLog ? 'Besides that log, one' : 'One'} file, progress.json: for each card, its id, its Leitner box and when it is due again. No images, video, sound or face data. Delete it with the button below.`,
    `<b>Network.</b> The SDK sends your API key to Presage to authenticate the session, and Presage counts usage credits. SDK telemetry (aggregate session summaries, never frames or measured values) is ${tel ? 'ON because TELEMETRY=on is set in .env' : 'off (enableTelemetry: false); set TELEMETRY=on in .env to share it'}.`,
    '<b>AI.</b> Out Loud uses no AI service and never calls the SDK\'s LLM Insights. Presage documents automatic Insights built from pulse, HRV and breathing values; Out Loud requests none of those, and the study screen counts any insight packet that still arrives.',
    '<b>Not a medical or monitoring tool.</b> Out Loud only decides when to show an answer. It makes no health claims, and it is meant for the person sitting in front of the camera, who turned it on.',
  ];
  $('privacy-facts').innerHTML = items.map((x) => `<li>${x}</li>`).join('');
  $('privacy-path').textContent = 'Progress file: ' + (app.config.dataFile || '-');
  $('privacy-result').textContent = '';
}

// ---- main loop -----------------------------------------------------------------------------
// Decisions run on a steady 50 ms timer; drawing runs on animation frames. Repaints can be
// throttled (a busy laptop, a hidden window) without changing when an answer is revealed.
let lastDlog = 0;
function logicTick() {
  const t = nowS();
  const sig = liveSnapshot();
  if (app.source && t - lastDlog > 2) {
    const d = app.source.diag ? app.source.diag() : null;
    if (d) {
      app.fpsIn = ((d.sent - (app.prevSent || 0)) / (t - lastDlog)).toFixed(1);
      app.dropIn = ((d.dropped - (app.prevDropped || 0)) / (t - lastDlog)).toFixed(1);
      app.prevSent = d.sent; app.prevDropped = d.dropped;
      dlog({ ev: 'diag', camera: d.camera, sentPerS: +app.fpsIn, droppedPerS: +app.dropIn, retries: d.retries });
    }
    lastDlog = t;
    dlog({ ev: 'sig', screen: app.screen, fresh: fresh(), face: sig.face, act: +sig.activity.toFixed(3), thr: +app.signal.opts.speakActivity.toFixed(3),
      talking: sig.talking, happy: sig.happy == null ? null : +sig.happy.toFixed(0), width: sig.width == null ? null : +sig.width.toFixed(3), counts: app.signal.counts });
  }
  if (app.source) {
    const n = app.signal.counts.landmarks;
    if (!app.lmPrev || t - app.lmPrev.t > 3) { if (app.lmPrev) app.lmPerS = +((n - app.lmPrev.n) / (t - app.lmPrev.t)).toFixed(1); app.lmPrev = { t, n }; }
    trackWeakness(t);
    watchStuck(t);
  }
  if (app.screen === 'calib') calibTick();
  if (app.screen === 'study' && !$('privacy').open) studyTick(t);
}

let lastDraw = 0;
function loop() {
  const t = nowS();
  // 15 redraws a second are plenty for the meters and leave the processor to the SDK.
  if ((app.screen === 'calib' || app.screen === 'study') && t - lastDraw > 0.065) { lastDraw = t; renderMeters(t, liveSnapshot()); }
  requestAnimationFrame(loop);
}

// ---- input -----------------------------------------------------------------------------------
window.addEventListener('keydown', (e) => {
  if (e.repeat && !['t', 's'].includes(e.key.toLowerCase())) return;
  const k = e.key.toLowerCase();
  if (app.source && app.source.kind === 'simulated') {
    if (k === 't') app.source.talk = true;
    if (k === 's') app.source.smile = true;
    if (k === 'h' && app.mic === 'sim' && app.screen === 'study' && study.queue && study.queue.current) {
      const c = study.queue.current;
      onWords({ k: 'heard', start: Date.now() - 1300, ms: 700, alts: [[c.id, 0.9, spokenForms(c.a)[0]]] });
    }
  }
  if ($('privacy').open) return; // typing in the "Your data" dialog never touches the card
  // A focused button must not also take Enter/Space as a click while studying.
  if (app.screen === 'study' && e.target && e.target.tagName === 'BUTTON' && (k === 'enter' || k === ' ')) { e.preventDefault(); e.target.blur(); }
  // D shows or hides the live numbers at any moment of a round, even while a card slides away.
  if (app.screen === 'study' && k === 'd') {
    const show = $('debug').hidden;
    $('debug').hidden = !show;
    // On a short screen the numbers would sit below the fold: they take the privacy box's place.
    $('privacy-mini').hidden = show;
    document.querySelector('.side .keys').hidden = show;
    return;
  }
  if (app.screen === 'study' && k === 'm' && !study.busy) { toggleSpeak(); return; }
  if (app.screen !== 'study' || !study.flow || study.busy) {
    if (app.screen === 'study' && k === 'escape') endStudy();
    else if (app.screen === 'study' && study.pending && ['y', 'arrowright', 'enter'].includes(k)) changeGrade(true);
    else if (app.screen === 'study' && study.pending && ['n', 'arrowleft', 'backspace'].includes(k)) changeGrade(false);
    return;
  }
  const f = study.flow;
  if (k === ' ' || k === 'spacebar') {
    e.preventDefault();
    const wasSpeaking = f.state === 'speaking'; // the lips had already started the answer
    const ev = f.reveal(nowS());
    if (ev) { if (wasSpeaking && app.mode === 'camera' && (!f.o.needWords || f.heard)) f.spokenFirst = true; study.reveals.manual++; dlog({ ev: 'card', what: 'space', wasSpeaking, spoke: +f.spoke.toFixed(2), peak: +f.peak.toFixed(3), thr: +app.signal.opts.speakActivity.toFixed(3), lag: +app.lag.toFixed(2), weak: app.weak, quiet: +f.quiet.toFixed(2), sinceSpeech: f.lastSpeech == null ? null : +(nowS() - f.lastSpeech).toFixed(2) }); onFlowEvent(ev); }
  }
  else if ((k === 'y' || k === 'arrowright' || k === 'enter') && f.state === 'revealed') { const ev = f.grade(true); if (ev) { study.grades.keys++; onFlowEvent(ev); } }
  else if ((k === 'n' || k === 'arrowleft' || k === 'backspace') && f.state === 'revealed') { const ev = f.grade(false); if (ev) { study.grades.keys++; onFlowEvent(ev); } }
  else if (k === 'escape') endStudy();
});
window.addEventListener('keyup', (e) => {
  if (!app.source || app.source.kind !== 'simulated') return;
  const k = e.key.toLowerCase();
  if (k === 't') app.source.talk = false;
  if (k === 's') app.source.smile = false;
});
window.addEventListener('beforeunload', () => { if (app.source) app.source.stop(); });

// ---- boot --------------------------------------------------------------------------------
async function boot() {
  app.config = await host.config();
  const raw = await host.decks();
  app.decks = raw.map((d) => parseDeck(d.text, d.id)).filter((d) => d.cards.length);
  app.deckId = app.decks[0] ? app.decks[0].id : null;
  app.progress = await host.loadProgress();
  if (app.config.speech) app.answerMode = 'speak';
  renderDecks();
  renderConsent();
  renderPrivacyMini();
  setMicChip();
  if (host.onWords) host.onWords(onWords);
  for (const i of document.querySelectorAll('#modes input')) i.addEventListener('change', () => { app.answerMode = i.value; renderModes(); loadSpeech(); });
  // On battery this kind of laptop slows down by a third or more, and the SDK needs all of it.
  if (navigator.getBattery && !app.config.web) {
    navigator.getBattery().then((b) => {
      const say = () => { $('power-note').hidden = b.charging; dlog({ ev: 'power', charging: b.charging, level: b.level }); };
      say(); b.addEventListener('chargingchange', say);
    }).catch(() => {});
  }
  $('btn-camera').onclick = () => (app.answerMode === 'speak' && !speechReady() ? downloadSpeech() : beginCalibration('live'));
  if (host.onSpeechProgress) host.onSpeechProgress((v) => { if (app.downloading) $('btn-camera').textContent = `Downloading... ${Math.floor(v * 100)}%`; });
  $('btn-sim').onclick = () => beginCalibration('sim');
  $('btn-keys').onclick = async () => { await stopSource(); app.smileOff = true; startStudy('keys'); };
  $('btn-open-decks').onclick = () => host.openDecks();
  if (app.config.web) $('btn-open-decks').hidden = true;
  $('btn-again').onclick = async () => {
    if (app.mode !== 'camera' || !app.lastKind) { startStudy('keys'); return; }
    const btn = $('btn-again');
    if (btn.disabled) return;
    btn.disabled = true; const label = btn.textContent; btn.textContent = 'Starting the camera...';
    try {
      // same person, same light: reuse this session's calibration instead of redoing it
      const ok = await startSource(app.lastKind);
      if (ok === 'stale') return;
      if (!ok) { renderDecks(); show('home'); return; }
      if (app.calibration) app.signal.setThresholds(app.calibration.thresholds);
      startStudy('camera');
    } finally { btn.disabled = false; btn.textContent = label; }
  };
  $('btn-home').onclick = async () => { cancelStarts(); await stopSource(); $('topbar-mid').textContent = ''; renderDecks(); show('home'); };
  $('btn-privacy').onclick = () => { renderPrivacyDialog(); $('privacy').showModal(); };
  $('btn-privacy-close').onclick = () => $('privacy').close();
  $('privacy').addEventListener('close', () => $('btn-privacy').blur());
  $('btn-delete').onclick = async () => {
    if (!window.confirm('Delete your saved progress? Every card becomes new again. This cannot be undone.')) return;
    const ok = await host.deleteProgress();
    app.progress = {};
    renderDecks();
    $('privacy-result').textContent = ok ? 'Deleted. Every card is new again.' : 'Could not delete the file.';
  };
  show('home');
  setInterval(logicTick, 50);
  requestAnimationFrame(loop);
}

boot().catch((e) => { console.error(e); banner('Out Loud failed to start: ' + e.message); });
