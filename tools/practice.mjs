// npm run practice: the normal app, plus practice.log with numbers-only signal readings
// (lip gap, activity, talking flag, smile score, frame rate, card events) for tuning.
// No images and no face points are written. The log is replaced on every run and is gitignored.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = path.join(root, 'practice.log');
rmSync(log, { force: true });
const electron = createRequire(import.meta.url)('electron');
console.log('Practice mode: numbers go to practice.log in the app folder.');
spawn(electron, ['.'], { cwd: root, stdio: 'inherit', env: { ...process.env, OUTLOUD_DEBUG_FILE: log } })
  .on('exit', (code) => process.exit(code ?? 0));
