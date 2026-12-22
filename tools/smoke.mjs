// Launches Electron with OUTLOUD_SMOKE=1 and passes through its output (no camera is used).
import { spawnSync } from 'node:child_process';
import electron from 'electron';
const r = spawnSync(electron, ['.'], { env: { ...process.env, OUTLOUD_SMOKE: '1' }, encoding: 'utf8', timeout: 60000 });
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
const ok = /SMOKE .*"hostBridge":true.*"sdkBridge":true/.test(r.stdout || '');
console.log(ok ? 'smoke: OK' : 'smoke: FAILED');
process.exit(ok ? 0 : 1);
