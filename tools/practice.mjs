// npm run practice: the normal app with the practice log switched on (see PRACTICE_LOG in
// .env.example). Each run gets its own numbers-only file in logs/; older ones are kept.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const electron = createRequire(import.meta.url)('electron');
console.log('Practice mode: numbers go to a new file in the logs folder.');
spawn(electron, ['.'], { cwd: root, stdio: 'inherit', env: { ...process.env, PRACTICE_LOG: '1' } })
  .on('exit', (code) => process.exit(code ?? 0));
