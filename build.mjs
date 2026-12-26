// build.mjs: bundles the renderer and the preload with esbuild.
import { build } from 'esbuild';
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

await build({
  entryPoints: ['src/renderer/app.js'],
  bundle: true,
  outfile: 'dist/renderer.js',
  platform: 'browser',
  format: 'iife',
  logLevel: 'warning',
});

await build({
  entryPoints: ['src/preload.js'],
  bundle: true,
  outfile: 'dist/preload.js',
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  logLevel: 'warning',
});

// The no-install page (docs/, served by GitHub Pages) runs the app's own Speak-mode rule.
await build({ entryPoints: ['src/try/try.js'], bundle: true, outfile: 'docs/try.js', platform: 'browser', format: 'iife', logLevel: 'warning' });

// For the browser-only simulator (npm run web): the decks as one JSON file.
mkdirSync('dist', { recursive: true });
const decks = readdirSync('decks').filter((f) => /\.(txt|md)$/i.test(f)).sort()
  .map((f) => ({ id: f.replace(/\.(txt|md)$/i, ''), text: readFileSync(join('decks', f), 'utf8') }));
writeFileSync('dist/decks.json', JSON.stringify(decks));
console.log(`built dist/renderer.js, dist/preload.js, ${decks.length} decks`);
