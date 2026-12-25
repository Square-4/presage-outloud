// sdk-host.js: runs the SmartSpectra SDK in its own background process (Electron
// utilityProcess), separate from the window.
//
// Why: on a two-core laptop, sending every camera frame from the window to the SDK
// (about 36 MB a second at 640x480) starved the pipeline. Tested with a perfect 30 fps
// video as the camera, only 5 to 17 frames a second reached the SDK, under the ~25 it needs.
// Here the SDK opens the webcam itself, so frames go from the camera straight into the
// SDK and never pass through the app window. The window receives only the decoded face
// metrics (a few KB a packet). The API key also stays in this process and main.js; the
// window never sees it.
//
// Messages in (from main.js): { kind: 'start', apiKey, metrics, telemetry, width, height,
//   testVideo? } and { kind: 'stop' }.
// Messages out: { kind: 'status' | 'validation' | 'metrics' | 'error' | 'insight' | 'frames'
//   | 'started' | 'startFailed' | 'stopped', ... }

'use strict';

const S = require('@smartspectra/node-sdk');

const port = process.parentPort;
let sdk = null;
let sent = 0, dropped = 0;
let framesTimer = null;
let stopping = false;
let last = null; // options of the current session, for restart()

function post(msg) { try { port.postMessage(msg); } catch { /* parent gone */ } }
function nameOf(table, value) {
  for (const [k, v] of Object.entries(table || {})) if (v === value) return k.replace(/^k/, '');
  return String(value);
}

async function stop(quiet) {
  stopping = true;
  clearInterval(framesTimer); framesTimer = null;
  const s = sdk; sdk = null;
  if (s) {
    try { await s.stopAsync(); } catch { /* not running */ }
    try { await s.destroy(); } catch { /* already gone */ }
  }
  if (!quiet) post({ kind: 'stopped' });
}

async function start(o) {
  if (sdk) await stop(true);
  last = o;
  stopping = false; sent = 0; dropped = 0;
  const metrics = [S.MetricType.FACE_LANDMARKS, S.MetricType.TALKING];
  if (o.expressions) metrics.push(S.MetricType.EXPRESSIONS);
  const s = new S.SmartSpectraSDK({
    apiKey: o.apiKey,
    requestedMetrics: metrics,
    enableTelemetry: !!o.telemetry,
    enableAccumulatedOutput: false,
  });
  sdk = s;
  s.on('processingStatus', (st) => post({ kind: 'status', status: nameOf(S.ProcessingStatus, st).toLowerCase(), error: st === S.ProcessingStatus.kError }));
  s.on('validationStatus', (code, _ts, hint) => post({ kind: 'validation', code, name: nameOf(S.ValidationCode, code), ok: code === S.ValidationCode.kOk, hint: hint || '' }));
  // The metrics buffer is protobuf bytes; the window decodes it with the SDK's own decoder.
  s.on('metrics', (buf) => post({ kind: 'metrics', buf: new Uint8Array(buf) }));
  s.on('insight', () => post({ kind: 'insight' }));
  s.on('error', (code, message, retryable) => post({ kind: 'error', code, name: nameOf(S.SmartSpectraErrorCode, code), message: String(message || ''), retryable: !!retryable }));
  s.on('frameSentThrough', (ok) => { if (ok) sent++; else dropped++; });
  framesTimer = setInterval(() => { post({ kind: 'frames', sent, dropped }); }, 1000);

  try {
    if (o.testVideo) {
      // Development only: a video file stands in for the webcam (OUTLOUD_TEST_VIDEO).
      s.useFile(o.testVideo, { interframeDelayMs: 33 });
    } else {
      s.useCamera(S.CameraSelection.default, { width: o.width, height: o.height, fps: 30 });
    }
    s.start();
    post({ kind: 'started', version: S.SmartSpectraSDK.version, input: o.testVideo ? 'file' : 'camera' });
  } catch (e) {
    clearInterval(framesTimer); framesTimer = null;
    sdk = null;
    try { await s.destroy(); } catch { /* nothing to free */ }
    post({ kind: 'startFailed', code: e && e.code, name: e && e.code != null ? nameOf(S.SmartSpectraErrorCode, e.code) : 'StartError', message: String((e && e.message) || e) });
  }
}

async function restart() {
  // After a dropped connection (kError + NetworkError): a new SDK object. reset() + start() on the old one
  // failed every time a real connection dropped.
  if (!sdk || stopping || !last) return;
  await start(last);
}

// If the app's main process dies without saying goodbye (a crash, or being killed), this
// process would otherwise keep running with the webcam on. Check every 2 s and exit if it
// is gone.
const parentPid = Number(process.env.OUTLOUD_PARENT_PID) || 0;
// The check runs in its own thread: the SDK's native calls can hold this thread for seconds,
// and a timer here would wait behind them. Killing the process releases the camera.
if (parentPid) {
  try {
    const { Worker } = require('node:worker_threads');
    new Worker(`
      const { workerData } = require('node:worker_threads');
      const alive = () => { try { process.kill(workerData, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } };
      setInterval(() => { if (!alive()) process.kill(process.pid, 'SIGKILL'); }, 1500);
    `, { eval: true, workerData: parentPid }).unref();
  } catch (e) { console.warn('[sdk-host] watchdog unavailable', e && e.message); }
}

// Handle one message at a time: a 'start' must wait until the previous session has fully
// stopped, because SmartSpectra sessions are process-wide and must not overlap.
let chain = Promise.resolve();
port.on('message', (e) => {
  const msg = e.data || {};
  chain = chain.then(() => {
    if (msg.kind === 'start') return start(msg).catch((err) => post({ kind: 'startFailed', name: 'StartError', message: String(err && err.message || err) }));
    if (msg.kind === 'stop') return stop();
    if (msg.kind === 'restart') return restart();
    return null;
  }).catch(() => {});
});
