// main.js: Electron main process for Out Loud.
//   - reads settings (including your Presage API key) from the .env file next to this file
//   - runs the SmartSpectra SDK in a background process that opens the webcam itself
//     (src/sdk-host.js), and relays only face metrics to the window. The browser-camera
//     path (bindSmartSpectraIpc) stays as a fallback: CAMERA=browser in .env
//   - grants the camera (video only, never the microphone) to the app's own page only
//   - in Speak mode, runs Windows' offline speech recognizer in its own process (src/listen.ps1)
//   - reads decks and stores your card progress (card ids and review dates, nothing else)

'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { app, BrowserWindow, session, ipcMain, shell, screen, utilityProcess } = require('electron');

if (app.isPackaged && !process.env.SMARTSPECTRA_CAPI_PATH) {
  const LIB = { darwin: 'libsmartspectra_capi.dylib', win32: 'smartspectra_capi.dll', linux: 'libsmartspectra_capi.so' }[process.platform];
  if (LIB) process.env.SMARTSPECTRA_CAPI_PATH = path.join(process.resourcesPath, 'smartspectra', LIB);
}

const { bindSmartSpectraIpc } = require('@smartspectra/node-sdk/main');

const ROOT = __dirname;
const DECKS_DIR = path.join(ROOT, 'decks');

// Minimal .env reader: KEY=value lines, # comments, optional quotes.
function readEnv(file) {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at < 1) continue;
    const key = line.slice(0, at).trim();
    let val = line.slice(at + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    out[key] = val;
  }
  return out;
}

const env = { ...readEnv(path.join(ROOT, '.env')) };
for (const k of ['PRESAGE_API_KEY', 'TELEMETRY', 'LITE', 'CAMERA_WIDTH', 'CAMERA_HEIGHT', 'SIMULATE', 'CAMERA', 'PRACTICE_LOG']) {
  if (process.env[k] != null && process.env[k] !== '') env[k] = process.env[k];
}
const yes = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());
const apiKey = String(env.PRESAGE_API_KEY || '').trim();
const config = {
  apiKey: apiKey && !/^(paste|your)/i.test(apiKey) ? apiKey : '',
  telemetry: yes(env.TELEMETRY),
  lite: yes(env.LITE),
  simulate: yes(env.SIMULATE),
  width: parseInt(env.CAMERA_WIDTH, 10) || 640,
  height: parseInt(env.CAMERA_HEIGHT, 10) || 480,
  // 'native' (default): the SDK opens the webcam in a background process.
  // 'browser': the window opens the camera and streams frames to the SDK (older path).
  camera: /^browser$/i.test(String(env.CAMERA || '').trim()) ? 'browser' : 'native',
};
// Development only: a video file stands in for the webcam in the native path.
const TEST_VIDEO = process.env.OUTLOUD_TEST_VIDEO || '';

// Practice log (PRACTICE_LOG=1 in .env, or npm run practice): one numbers-only file per run in
// logs/, the newest 20 kept. Off by default. OUTLOUD_DEBUG_FILE=<path> picks the file instead.
const LOG_DIR = path.join(ROOT, 'logs');
let logFile = process.env.OUTLOUD_DEBUG_FILE || '';
if (!logFile && yes(env.PRACTICE_LOG) && process.env.OUTLOUD_SMOKE !== '1') {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    for (const f of fs.readdirSync(LOG_DIR).filter((x) => /^round-.*\.log$/.test(x)).sort().slice(0, -19)) fs.unlinkSync(path.join(LOG_DIR, f));
    const d = new Date(), z = (n) => String(n).padStart(2, '0');
    logFile = path.join(LOG_DIR, `round-${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.log`);
    fs.writeFileSync(logFile, '[outloud] ' + JSON.stringify({ t: 0, ev: 'run', at: d.toISOString(), width: config.width, height: config.height, lite: config.lite, camera: config.camera }) + '\n');
  } catch (e) { console.warn('[outloud] could not write the practice log:', e.message); logFile = ''; }
}

function progressFile() { return path.join(app.getPath('userData'), 'progress.json'); }

function listDecks() {
  let files = [];
  try { files = fs.readdirSync(DECKS_DIR).filter((f) => /\.(txt|md)$/i.test(f)).sort(); } catch { /* no decks folder */ }
  return files.map((f) => ({ id: f.replace(/\.(txt|md)$/i, ''), text: fs.readFileSync(path.join(DECKS_DIR, f), 'utf8') }));
}

// The window gets the settings but not the key itself, except in the browser-camera
// fallback, where the window-side SDK needs it.
ipcMain.handle('outloud:config', () => ({ ...config, apiKey: config.camera === 'browser' ? config.apiKey : '', hasKey: !!config.apiKey, dataFile: progressFile(), testVideo: !!TEST_VIDEO, practiceLog: logFile, speech: speechAvailable }));

// ---- background SDK process (native camera) --------------------------------------------
let host = null;
let hostWin = null;
// Start failures that mean "the background camera can't work here", so the window camera may
// take over. Key, credit and network errors are not among them.
const FALLBACK_ERRORS = new Set(['InputUnavailable', 'HostExited', 'StartError']);
let nativeFailed = false; // the background camera could not start, so the window path may need the key
function toWindow(msg) { if (hostWin && !hostWin.isDestroyed()) hostWin.webContents.send('outloud:sdk', msg); }
function ensureHost() {
  if (host) return host;
  host = utilityProcess.fork(path.join(ROOT, 'src', 'sdk-host.js'), [], { serviceName: 'Out Loud SmartSpectra', stdio: 'inherit', env: { ...process.env, OUTLOUD_PARENT_PID: String(process.pid) } });
  host.on('message', (msg) => {
    if (msg && msg.kind === 'startFailed' && FALLBACK_ERRORS.has(msg.name)) nativeFailed = true;
    toWindow(msg);
  });
  host.on('exit', (code) => { host = null; toWindow({ kind: 'hostExit', code }); });
  return host;
}
ipcMain.handle('outloud:sdk:start', (e, opts) => {
  hostWin = BrowserWindow.fromWebContents(e.sender);
  if (!config.apiKey) return false;
  ensureHost().postMessage({ kind: 'start', apiKey: config.apiKey, telemetry: config.telemetry,
    expressions: !(opts && opts.lite), width: config.width, height: config.height, testVideo: TEST_VIDEO || null });
  return true;
});
ipcMain.handle('outloud:sdk:stop', () => new Promise((resolve) => {
  if (!host) return resolve(true);
  const h = host;
  const done = () => { clearTimeout(timer); h.removeListener('message', onMsg); resolve(true); };
  const onMsg = (m) => { if (m && m.kind === 'stopped') done(); };
  const timer = setTimeout(done, 8000);
  h.on('message', onMsg);
  h.postMessage({ kind: 'stop' });
}));
// Only for the browser-camera path: when CAMERA=browser, or after the native camera failed.
// Otherwise the window does not get the key.
ipcMain.handle('outloud:browserKey', () => (config.camera === 'browser' || nativeFailed ? config.apiKey : ''));
ipcMain.handle('outloud:nativeFailed', () => { nativeFailed = true; return true; });
ipcMain.handle('outloud:sdk:restart', () => { if (host) host.postMessage({ kind: 'restart' }); return !!host; });
app.on('before-quit', () => { if (host) { try { host.kill(); } catch { /* gone */ } } });

// ---- Speak mode: the word check (src/listen.ps1) -----------------------------------------
// Windows' own offline speech recognizer in a separate process. It starts only after the user
// chose Speak and pressed the button that says so; "stop" lets go of the microphone.
const TEST_AUDIO = process.env.OUTLOUD_TEST_AUDIO || ''; // development only: a WAV file instead of the microphone
let ears = null;
let earsWin = null;
const speechAvailable = process.platform === 'win32';
function toEarsWindow(msg) { if (earsWin && !earsWin.isDestroyed()) earsWin.webContents.send('outloud:words', msg); }
function ensureEars() {
  if (ears) return ears;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'src', 'listen.ps1'), ...(TEST_AUDIO ? ['-Wav', TEST_AUDIO] : [])],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  ears = child;
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let at;
    while ((at = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, at).trim(); buf = buf.slice(at + 1);
      if (!line) continue;
      try { toEarsWindow(JSON.parse(line)); } catch { /* not ours */ }
    }
  });
  child.stdin.on('error', () => {});
  const gone = (why) => { if (ears !== child) return; ears = null; toEarsWindow({ k: 'error', name: 'Exited', message: String(why) }); };
  child.on('error', (e) => gone(e.message));
  child.on('exit', (code) => gone(code));
  return child;
}
ipcMain.handle('outloud:words:start', (e, answers) => {
  if (!speechAvailable || !answers || typeof answers !== 'object') return false;
  earsWin = BrowserWindow.fromWebContents(e.sender);
  // \uXXXX keeps the pipe plain ASCII, whatever code page PowerShell uses.
  const line = JSON.stringify({ cmd: 'start', answers }).replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  ensureEars().stdin.write(line + '\n');
  return true;
});
ipcMain.handle('outloud:words:stop', () => { if (ears) ears.stdin.write('{"cmd":"stop"}\n'); return true; });
app.on('before-quit', () => { if (ears) { const c = ears; ears = null; try { c.kill(); } catch { /* gone */ } } });
ipcMain.handle('outloud:decks', () => listDecks());
ipcMain.handle('outloud:progress:load', () => {
  const file = progressFile();
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; } // no file yet
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* fall through */ }
  // Unreadable: keep a copy instead of overwriting it on the next grade.
  try { fs.renameSync(file, file.replace(/\.json$/, `.unreadable-${Date.now()}.json`)); } catch { /* ignore */ }
  console.warn('[outloud] progress.json was unreadable; a copy was kept next to it and progress starts fresh');
  return {};
});
ipcMain.handle('outloud:progress:save', (_e, data) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const file = progressFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write a temp file, then rename over the old one, so a crash mid-write cannot corrupt it.
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
  return true;
});
ipcMain.handle('outloud:progress:delete', () => {
  try { fs.unlinkSync(progressFile()); } catch { /* nothing to delete */ }
  return !fs.existsSync(progressFile());
});
ipcMain.handle('outloud:openDecks', () => shell.openPath(DECKS_DIR));
// OUTLOUD_DEBUG=1 prints numbers-only diagnostics (thresholds, counts, error names) to the
// terminal for tuning, without images or landmarks.
// OUTLOUD_DEBUG_FILE=<path> appends the same lines to that file instead (Electron on Windows
// often has no console attached). Only for tuning; delete the file afterwards.
ipcMain.on('outloud:log', (_e, obj) => {
  let line;
  try { line = '[outloud] ' + JSON.stringify(obj); } catch { return; }
  if (logFile) { try { fs.appendFileSync(logFile, line + '\n'); } catch { /* ignore */ } }
  else if (process.env.OUTLOUD_DEBUG === '1') console.log(line);
});

function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    width: Math.min(1280, area.width),
    height: Math.min(800, area.height),
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#14121a',
    autoHideMenuBar: true,
    title: 'Out Loud',
    webPreferences: {
      preload: path.join(ROOT, 'dist', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  bindSmartSpectraIpc(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.loadFile(path.join(ROOT, 'index.html'));
  if (process.env.OUTLOUD_DEVTOOLS === '1') win.webContents.openDevTools({ mode: 'detach' });
  // `npm run smoke`: load the app, check the bridges and the decks, print a line, quit.
  // Never touches the camera.
  if (process.env.OUTLOUD_SMOKE === '1') {
    win.webContents.on('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      const r = await win.webContents.executeJavaScript(`(async () => (window.outloudHost.log({ ev: 'smoke-log' }), {
        hostBridge: typeof window.outloudHost === 'object',
        sdkBridge: typeof window.__smartspectraBridge === 'object',
        decks: document.querySelectorAll('.deck').length,
        hasKey: (await window.outloudHost.config()).hasKey,
        banner: document.getElementById('banner').hidden ? '' : document.getElementById('banner').textContent,
      }))()`);
      console.log('SMOKE ' + JSON.stringify({ ...r, nativeSdkLoaded: true, electron: process.versions.electron }));
      app.quit();
    });
  }
}

app.whenReady().then(() => {
  // Camera only, only for our own bundled page. Any request that includes audio is refused.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = (details && details.requestingUrl) || (wc && wc.getURL()) || '';
    const types = (details && details.mediaTypes) || [];
    const cameraOnly = types.length === 1 && types[0] === 'video';
    callback(permission === 'media' && cameraOnly && url.startsWith('file://'));
  });
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
