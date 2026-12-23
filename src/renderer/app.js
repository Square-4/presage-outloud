// app.js: Out Loud renderer. Screens: home (consent + deck) -> calibration -> study -> summary.

'use strict';

const { SignalState, Calibration, CardFlow, PHASES, DEFAULTS } = require('./detector');
const { parseDeck, buildSession, countDue, grade, SessionQueue } = require('./deck');
const { LiveSource, SimSource } = require('./signals');

const $ = (id) => document.getElementById(id);
const nowS = () => performance.now() / 1000;
const SESSION_SIZE = 12;

// ---- host: Electron preload bridge, or a browser stand-in for the simulator ----------
const webHost = {
  web: true,
  async config() { return { web: true, simulate: true, hasKey: false, telemetry: false, lite: false, dataFile: 'this browser (localStorage)' }; },
  async decks() { const r = await fetch('dist/decks.json'); return r.json(); },
  async loadProgress() { try { return JSON.parse(localStorage.getItem('outloud.progress') || '{}'); } catch { return {}; } },
  async saveProgress(p) { localStorage.setItem('outloud.progress', JSON.stringify(p)); return true; },
  async deleteProgress() { localStorage.removeItem('outloud.progress'); return true; },
  async openDecks() { return ''; },
};
const host = window.outloudHost || webHost;
const dlog = (obj) => { try { if (host.log) host.log({ t: +performance.now().toFixed(0), ...obj }); } catch { /* ignore */ } };

const app = {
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
  screen: 'home',
  validation: null,
  lipTrace: [],
};

// ---- small helpers ---------------------------------------------------------------------
function show(screen) {
  for (const id of ['home', 'calib', 'study', 'summary']) $('screen-' + id).hidden = id !== screen;
  app.screen = screen;
}

function banner(text, kind = 'error') {
  const b = $('banner');
  if (!text) { b.hidden = true; return; }
  b.textContent = text; b.className = 'banner' + (kind === 'info' ? ' info' : ''); b.hidden = false;
}

function setSourceChip() {
  const c = $('chip-source');
  if (!app.source) { c.textContent = 'Camera off'; c.className = 'chip'; return; }
  if (app.source.kind === 'simulated') { c.textContent = 'SIMULATED signals'; c.className = 'chip sim'; return; }
  c.textContent = 'Camera on · SmartSpectra live'; c.className = 'chip live';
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
  if (v.ok) return fresh() && app.signal.face ? '' : 'Waiting for face measurements...';
  if (v.name === 'ChestNotVisible') return '';
  return HINTS[v.name] || v.hint || v.name;
}

const ERRORS = {
  AuthenticationFailed: 'Presage did not accept the API key. Check PRESAGE_API_KEY in the .env file, then restart.',
  CreditExhausted: 'Your Presage credits are used up for now. Keys-only mode still works.',
  MetricNotAuthorized: 'Your Presage plan does not include a requested face metric. Try LITE=1 in .env, or redeem the Premium code.',
  NetworkError: 'Could not reach Presage to check the API key. Check the internet connection.',
  SustainedLowFrameRate: 'The camera frame rate stayed too low. Add light, close other apps, or set LITE=1 in .env.',
  InputUnavailable: 'The camera is not available. Close other apps that use it and try again.',
};

// ---- source lifecycle ------------------------------------------------------------------
async function startSource(kind) {
  await stopSource();
  app.signal.reset();
  app.signal.setThresholds({ ...DEFAULTS });
  app.validation = null;
  app.insightPackets = 0;
  app.prevSent = 0; app.prevDropped = 0; app.fpsIn = null; app.dropIn = null;
  const src = kind === 'sim' ? new SimSource()
    : new LiveSource({ apiKey: app.config.apiKey, lite: app.config.lite, telemetry: app.config.telemetry, width: app.config.width, height: app.config.height });
  app.source = src;
  src.on('metrics', (m) => {
    if (app.signal.ingest(m)) {
      app.lastMetricsWall = nowS();
      if (calib.active) calib.sample();
    }
  });
  src.on('validation', (v) => { if (!app.validation || app.validation.name !== v.name) dlog({ ev: 'validation', name: v.name }); app.validation = v; });
  src.on('status', (s) => { dlog({ ev: 'status', s }); if (s === 'running' && !$('banner').hidden && $('banner').classList.contains('info')) banner(null); });
  src.on('recovering', (n) => { dlog({ ev: 'recovering', n }); banner(`SmartSpectra stopped (${app.lastErrorName || 'error'}). Restarting it, attempt ${n} of 3...`, 'info'); });
  src.on('insight', (n) => { app.insightPackets = n; renderPrivacyMini(); });
  src.on('stream', (stream) => { $('calib-video').srcObject = stream; $('study-video').srcObject = stream; for (const id of ['calib-video', 'study-video']) $(id).play().catch(() => {}); });
  src.on('error', (e) => {
    console.warn('[outloud] SDK error', e);
    dlog({ ev: 'sdk-error', name: e.name, retryable: e.retryable, message: e.message });
    app.lastErrorName = e.name;
    if (e.retryable) return;
    banner((ERRORS[e.name] || `SmartSpectra error ${e.name}: ${e.message}`));
  });
  $('calib-sim').hidden = $('study-sim').hidden = src.kind !== 'simulated';
  setSourceChip();
  renderPrivacyMini();
  try {
    await src.start();
  } catch (err) {
    const name = err && err.name;
    if (name === 'NotAllowedError') banner('Camera permission was refused. Out Loud cannot read your lips without it; keys-only mode still works.');
    else if (name === 'NotFoundError' || name === 'NotReadableError') banner('No camera could be opened. Is another app using it?');
    else banner('Could not start SmartSpectra: ' + ((err && err.message) || err));
    await stopSource();
    return false;
  }
  return true;
}

async function stopSource() {
  const src = app.source; app.source = null;
  if (src) { try { await src.stop(); } catch (e) { console.warn(e); } }
  $('calib-video').srcObject = null; $('study-video').srcObject = null;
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
    row.querySelector('.deck-about').textContent = d.about || `${d.cards.length} cards`;
    row.querySelector('.deck-count').innerHTML = `<b>${c.due}</b> due · <b>${c.fresh}</b> new<br>${c.total} cards`;
    row.addEventListener('click', () => { app.deckId = d.id; renderDecks(); });
    list.appendChild(row);
  }
}

function renderConsent() {
  const cfg = app.config;
  $('consent-telemetry').textContent = cfg.telemetry ? 'ON (you set TELEMETRY=on)' : 'off';
  const cam = $('btn-camera'), sim = $('btn-sim'), note = $('consent-note');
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
  sample() {
    if (this.phase < 0 || this.phase >= PHASES.length) return;
    if (nowS() - this.phaseStart < 0.7) return; // let the previous phase's movement settle
    this.data.add(PHASES[this.phase].id, app.signal.snapshot());
  },
};

function renderPhases() {
  const ol = $('phases');
  ol.textContent = '';
  PHASES.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = i < calib.phase ? 'done' : i === calib.phase ? 'active' : '';
    li.innerHTML = '<div class="fill"></div><span></span>';
    li.querySelector('span').textContent = `${i + 1}. ${p.id === 'quiet' ? 'Stay quiet' : p.id === 'speak' ? 'Count out loud' : 'Smile'} (${p.seconds}s)`;
    ol.appendChild(li);
  });
}

async function beginCalibration(kind) {
  banner(null);
  show('calib');
  $('calib-actions').innerHTML = '<button class="ghost" id="btn-calib-cancel" type="button">Cancel</button>';
  $('btn-calib-cancel').onclick = cancelCalibration;
  $('calib-say').textContent = 'Starting the camera...';
  calib.active = true; calib.phase = -1; calib.data = new Calibration(); calib.waitingSince = nowS();
  renderPhases();
  const ok = await startSource(kind);
  if (!ok) { calib.active = false; show('home'); return; }
  app.mode = 'camera';
  $('calib-say').textContent = 'Waiting for the first face measurements (the SDK warms up for a few seconds)...';
}

function calibTick() {
  if (!calib.active) return;
  const t = nowS();
  if (calib.phase === -1) {
    // start once the face has been seen for a moment
    if (fresh() && app.signal.face) { calib.phase = 0; calib.phaseStart = t; renderPhases(); $('calib-say').textContent = PHASES[0].say; }
    else if (t - calib.waitingSince > 25) $('calib-say').textContent = 'Still no face measurements. Check the hint on the camera picture, light and distance.';
    return;
  }
  const p = PHASES[calib.phase];
  const frac = Math.min(1, (t - calib.phaseStart) / p.seconds);
  const li = $('phases').children[calib.phase];
  if (li) li.querySelector('.fill').style.width = (frac * 100).toFixed(1) + '%';
  if (frac >= 1) {
    calib.phase++;
    calib.phaseStart = t;
    renderPhases();
    if (calib.phase < PHASES.length) $('calib-say').textContent = PHASES[calib.phase].say;
    else finishCalibration();
  }
}

function finishCalibration() {
  calib.active = false;
  const r = calib.data.result();
  console.log('[outloud] calibration', JSON.stringify(r));
  dlog({ ev: 'calibration', ok: r.ok, problems: r.problems, thresholds: r.thresholds, stats: r.stats, check: r.check, counts: app.signal.counts });
  app.calibration = r;
  const acts = $('calib-actions');
  acts.textContent = '';
  const btn = (label, cls, fn) => { const b = document.createElement('button'); b.className = cls; b.type = 'button'; b.textContent = label; b.onclick = fn; acts.appendChild(b); return b; };
  if (!r.ok) {
    $('calib-say').textContent = r.problems.includes('face')
      ? 'I lost your face during calibration. Check the light and distance, then try again.'
      : "I couldn't see your lips move clearly. Sit a little closer with light on your face, and try again.";
    btn('Try again', 'primary', () => beginCalibration(app.source && app.source.kind === 'simulated' ? 'sim' : 'live'));
    btn('Study with keys only', 'ghost', async () => { await stopSource(); startStudy('keys'); });
    return;
  }
  app.signal.setThresholds(r.thresholds);
  app.smileOff = r.problems.includes('smile');
  const pct = (x) => Math.round(x * 100) + '%';
  const check = r.check ? ` Self-check: your counting read as speech ${pct(r.check.speakHit)} of the time, sitting quietly ${pct(r.check.quietFalse)}.` : '';
  $('calib-say').textContent = (app.smileOff
    ? 'Lips: got it. Smiles were hard to tell apart, so grade with Y / N after each reveal.'
    : 'All set. Say each answer, then smile if you were right.') + check;
  btn('Start studying', 'primary', () => startStudy('camera')).focus();
  btn('Redo calibration', 'ghost', () => beginCalibration(app.source && app.source.kind === 'simulated' ? 'sim' : 'live'));
}

async function cancelCalibration() {
  calib.active = false;
  await stopSource();
  show('home');
}

// ---- study ---------------------------------------------------------------------------------
const study = { queue: null, flow: null, deck: null, busy: false, cardStart: 0, results: [] };

function currentDeck() { return app.decks.find((d) => d.id === app.deckId) || app.decks[0]; }

function startStudy(mode) {
  app.mode = mode;
  const deck = currentDeck();
  if (!deck) { banner('No decks found in the decks folder.'); show('home'); return; }
  let cards = buildSession(deck, app.progress, Date.now(), SESSION_SIZE);
  if (!cards.length) cards = deck.cards.slice(0, SESSION_SIZE); // nothing due: free practice
  study.deck = deck;
  study.queue = new SessionQueue(cards);
  study.results = cards.map(() => null);
  study.flow = new CardFlow(app.smileOff || mode !== 'camera' ? { gradeWindowS: Infinity } : {});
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

function showCard() {
  const card = study.queue.current;
  if (!card) { endStudy(); return; }
  const el = $('card');
  el.className = 'card enter';
  $('card-q').textContent = card.q;
  $('card-answer').textContent = card.a;
  $('fog-label').textContent = app.mode === 'camera' ? 'Say it first' : 'Answer out loud, then press Space';
  $('grade').hidden = true;
  $('stamp').textContent = '';
  study.flow.begin(nowS());
  study.busy = false;
  study.cardStart = nowS();
  renderDots();
  setPrompt();
  requestAnimationFrame(() => requestAnimationFrame(() => { el.className = 'card'; }));
}

function setPrompt() {
  const f = study.flow, p = $('prompt');
  if (!f) return;
  if (f.state === 'ask') {
    const long = nowS() - study.cardStart > 15;
    p.innerHTML = app.mode === 'camera'
      ? (long ? 'Not sure? Say <b>"pass"</b> and the answer will show.' : '<b>Say the answer</b> out loud, or mouth it.')
      : 'Say your answer, then press <kbd>Space</kbd>.';
  } else if (f.state === 'speaking') p.innerHTML = 'I can see you answering... <b>stop when you are done</b>.';
  else if (f.state === 'revealed') p.innerHTML = f.spokenFirst ? 'You said it first. Were you right?' : 'Revealed. Were you right?';
  else p.textContent = '';
}

function onFlowEvent(ev) {
  const el = $('card');
  if (ev === 'armed') { el.classList.add('armed'); $('fog-label').textContent = 'Answering... stop when you are done'; setPrompt(); }
  if (ev === 'revealed') {
    el.classList.remove('armed'); el.classList.add('revealed');
    $('grade').hidden = false;
    const auto = app.mode === 'camera' && !app.smileOff;
    $('grade-title').textContent = auto ? 'Smile if you got it' : 'Did you get it?';
    $('grade-sub').innerHTML = auto ? 'no smile in 6 s = see it again soon · or <kbd>Y</kbd> / <kbd>N</kbd>' : '<kbd>Y</kbd> got it · <kbd>N</kbd> again';
    $('ring-time').style.display = auto ? '' : 'none';
    setPrompt();
  }
  if (ev === 'got' || ev === 'again') finishCard(ev === 'got');
}

async function finishCard(got) {
  if (study.busy) return;
  study.busy = true;
  const card = study.queue.current;
  const el = $('card');
  $('stamp').textContent = got ? 'GOT IT' : 'AGAIN';
  el.classList.add(got ? 'got' : 'again');
  $('grade').hidden = true;
  $('prompt').textContent = '';
  app.progress = grade(app.progress, study.deck.id, card.id, got, Date.now());
  host.saveProgress(app.progress).catch((e) => console.warn('save failed', e));
  study.queue.answer(got, study.flow.spokenFirst);
  setTimeout(() => { el.classList.add(got ? 'leave-right' : 'leave-left'); }, 650);
  setTimeout(showCard, 1150);
}

function studyTick(t, sig) {
  const f = study.flow;
  if (!f || study.busy) return;
  if (app.mode === 'camera' && (f.state === 'ask' || f.state === 'speaking') && sig.speaking) {
    study.speech.frames++; if (sig.byLips) study.speech.lips++; if (sig.byFlag) study.speech.flag++;
  }
  const ev = app.mode === 'camera' ? f.tick(t, sig) : (f.lastNow = t, null);
  if (ev === 'revealed') study.reveals.auto++;
  if (ev) dlog({ ev: 'card', what: ev, act: +sig.activity.toFixed(3), happy: sig.happy, width: sig.width && +sig.width.toFixed(3), lips: sig.byLips, flag: sig.byFlag });
  if (ev === 'got') study.grades.smile++;
  if (ev === 'again') study.grades.timeout++;
  if (ev) onFlowEvent(ev);
  if (f.state === 'ask' && Math.floor(t - study.cardStart) === 15) setPrompt();
  if (f.state === 'revealed') {
    const total = f.o.gradeWindowS;
    if (Number.isFinite(total)) $('ring-time').style.strokeDashoffset = (175.9 * (1 - f.gradeRemaining() / total)).toFixed(1);
    $('ring-smile').style.strokeDashoffset = (138.2 * (1 - f.smileProgress(t))).toFixed(1);
  }
}

async function endStudy() {
  const s = study.queue.summary();
  dlog({ ev: 'round', summary: s, speech: study.speech, reveals: study.reveals, grades: study.grades, counts: app.signal.counts, insights: app.insightPackets });
  study.flow = null;
  // the camera goes off at the end of every round
  app.lastKind = app.source ? (app.source.kind === 'simulated' ? 'sim' : 'live') : null;
  stopSource();
  $('sum-title').textContent = s.missed ? 'Round done. A few to revisit.' : 'Round done. Clean sweep.';
  $('sum-stats').innerHTML = '';
  const stat = (n, label) => { const d = document.createElement('div'); d.innerHTML = '<b></b><span></span>'; d.querySelector('b').textContent = n; d.querySelector('span').textContent = label; $('sum-stats').appendChild(d); };
  stat(s.cards, 'cards');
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
    p.textContent = `How the camera did: ${rv.auto} of ${rv.auto + rv.manual} answers were revealed by your lips alone` +
      ` (${rv.manual} needed Space). While you answered, lip movement saw you speaking ${pct(sp.lips, sp.frames)} of the time` +
      ` and the SDK's talking flag ${pct(sp.flag, sp.frames)}. Grades: ${gr.smile} by smile, ${gr.timeout} by timeout, ${gr.keys} by key.`;
    list.appendChild(p);
  }
  const missed = study.queue.done.filter((d) => !d.got || d.tries > 1);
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
  const top = Math.max(thr * 2.2, 0.5);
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
  $('dot-talk').className = 'dot' + (fresh() && sig.talking ? ' on' : '');
  drawLips(app.screen === 'calib' ? 'calib-lips' : 'study-lips', t);
  const hint = hintText();
  for (const id of ['calib-hint', 'study-hint']) { $(id).textContent = hint; $(id).className = 'cam-hint' + (app.validation && !app.validation.ok ? ' warn' : ''); }
  if (app.source) {
    const c = app.signal.counts;
    $('sig-source').textContent = `${app.source.kind === 'simulated' ? 'SIMULATED' : 'SmartSpectra ' + (app.source.version || '')} · ${c.landmarks} face sets · ${c.talking} talking · ${c.expressions} expression`;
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
      app.source && app.source.camera ? `camera        ${app.source.camera.width}x${app.source.camera.height} @ ${app.source.camera.fps} fps · SDK took ${app.fpsIn || '-'}/s, dropped ${app.dropIn || '-'}/s` : '',
      app.calibration ? `calib         ${JSON.stringify(app.calibration.stats, (k, v) => typeof v === 'number' ? +v.toFixed(3) : v)}` : '',
    ].join('\n');
  }
}

function renderPrivacyMini() {
  const live = app.source && app.source.kind === 'live';
  $('privacy-mini').innerHTML =
    `<b>Microphone:</b> never used<br>` +
    `<b>Video:</b> ${app.source ? 'analysed on this computer, not saved' : 'camera off'}<br>` +
    `<b>SDK telemetry:</b> ${app.config && app.config.telemetry ? 'on (TELEMETRY=on)' : 'off'}<br>` +
    `<b>AI insight packets:</b> ${live ? app.insightPackets : 0} received (Out Loud never asks for any)`;
}

function renderPrivacyDialog() {
  const tel = app.config.telemetry;
  const items = [
    '<b>Camera.</b> Turns on only after you press "Turn on camera" and off when you finish the round, go back, or close the app. Out Loud asks for video only; the app refuses any microphone request.',
    '<b>On-device analysis.</b> Frames go from the camera to the Presage SmartSpectra SDK running on this computer. Out Loud requests only face landmarks, the talking flag and expressions. It does not request pulse, breathing or HRV.',
    '<b>What Out Loud keeps in memory.</b> Each set of face points is reduced at once to two numbers (lip gap, mouth width) and dropped. The last 4 seconds of lip movement are kept for the meter. Calibration thresholds live in memory and vanish when the app closes.',
    `<b>What is saved to disk.</b> One file, progress.json: for each card, its id, its Leitner box and when it is due again. No images, video, face data or signal values. Delete it with the button below.`,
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
  if (app.screen === 'calib') calibTick();
  if (app.screen === 'study') studyTick(t, sig);
}

function loop() {
  const t = nowS();
  if (app.screen === 'calib' || app.screen === 'study') renderMeters(t, liveSnapshot());
  requestAnimationFrame(loop);
}

// ---- input -----------------------------------------------------------------------------------
window.addEventListener('keydown', (e) => {
  if (e.repeat && !['t', 's'].includes(e.key.toLowerCase())) return;
  const k = e.key.toLowerCase();
  if (app.source && app.source.kind === 'simulated') {
    if (k === 't') app.source.talk = true;
    if (k === 's') app.source.smile = true;
  }
  if (app.screen !== 'study' || !study.flow || study.busy) {
    if (app.screen === 'study' && k === 'escape') endStudy();
    return;
  }
  const f = study.flow;
  if (k === ' ' || k === 'spacebar') { e.preventDefault(); const ev = f.reveal(nowS()); if (ev) { study.reveals.manual++; onFlowEvent(ev); } }
  else if ((k === 'y' || k === 'arrowright' || k === 'enter') && f.state === 'revealed') { const ev = f.grade(true); if (ev) { study.grades.keys++; onFlowEvent(ev); } }
  else if ((k === 'n' || k === 'arrowleft' || k === 'backspace') && f.state === 'revealed') { const ev = f.grade(false); if (ev) { study.grades.keys++; onFlowEvent(ev); } }
  else if (k === 'd') $('debug').hidden = !$('debug').hidden;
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
  renderDecks();
  renderConsent();
  renderPrivacyMini();
  $('btn-camera').onclick = () => beginCalibration('live');
  $('btn-sim').onclick = () => beginCalibration('sim');
  $('btn-keys').onclick = async () => { await stopSource(); app.smileOff = true; startStudy('keys'); };
  $('btn-open-decks').onclick = () => host.openDecks();
  if (app.config.web) $('btn-open-decks').hidden = true;
  $('btn-again').onclick = async () => {
    if (app.mode !== 'camera' || !app.lastKind) { startStudy('keys'); return; }
    // same person, same light: reuse this session's calibration instead of redoing it
    if (!(await startSource(app.lastKind))) { show('home'); return; }
    if (app.calibration) app.signal.setThresholds(app.calibration.thresholds);
    startStudy('camera');
  };
  $('btn-home').onclick = async () => { await stopSource(); $('topbar-mid').textContent = ''; renderDecks(); show('home'); };
  $('btn-privacy').onclick = () => { renderPrivacyDialog(); $('privacy').showModal(); };
  $('btn-privacy-close').onclick = () => $('privacy').close();
  $('btn-delete').onclick = async () => {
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
