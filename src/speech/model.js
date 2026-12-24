// model.js: the speech model files. They are not in this repository: Speak mode downloads them
// once (67 MB, from Hugging Face, one fixed version) and checks each file's SHA-256.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DIR = path.join(__dirname, '..', '..', 'models', 'moonshine-base');
const BASE = 'https://huggingface.co/onnx-community/moonshine-base-ONNX/resolve/b1e9b6aae3c3c7298f10c3798393fdf38e8fbbad/';
const FILES = [
  { name: 'config.json', from: 'config.json', size: 922, sha: 'fab7241d1e9fc6c2370c4c6dfb5da79bb54d67ed9ab6b507ac51d29d2abe01d1' },
  { name: 'tokenizer.json', from: 'tokenizer.json', size: 3761754, sha: '7b913404bdd039af4756783218af4440bc07fb7d6d8258d677e34f95b3ec416f' },
  { name: 'encoder_model_quantized.onnx', from: 'onnx/encoder_model_quantized.onnx', size: 20513063, sha: '1dd9ab0a7f987113d30affcba5a068d11c8f90fa0223caa3e491ade431ad9751' },
  { name: 'decoder_model_merged_quantized.onnx', from: 'onnx/decoder_model_merged_quantized.onnx', size: 42498870, sha: 'cc9f3cd6698a369c6008b41aa60aa3fb3322e7f03c9bdf19d8e6b7200afca4f3' },
];
const TOTAL = FILES.reduce((s, f) => s + f.size, 0);

const present = (dir = DIR) => FILES.every((f) => { try { return fs.statSync(path.join(dir, f.name)).size === f.size; } catch { return false; } });

// A file only gets its real name once its checksum is right, so a broken download is never used.
async function download(onProgress = () => {}, dir = DIR, get = fetch) {
  fs.mkdirSync(dir, { recursive: true });
  let done = 0;
  for (const f of FILES) {
    const file = path.join(dir, f.name), tmp = file + '.part';
    try { if (fs.statSync(file).size === f.size) { done += f.size; onProgress(done / TOTAL); continue; } } catch { /* not there yet */ }
    const res = await get(BASE + f.from);
    if (!res.ok || !res.body) throw new Error(`${f.name}: HTTP ${res.status}`);
    const hash = crypto.createHash('sha256'), out = fs.openSync(tmp, 'w');
    try { for await (const chunk of res.body) { hash.update(chunk); fs.writeSync(out, chunk); done += chunk.length; onProgress(Math.min(1, done / TOTAL)); } } finally { fs.closeSync(out); }
    if (hash.digest('hex') !== f.sha) { fs.unlinkSync(tmp); throw new Error(`${f.name}: wrong checksum`); }
    fs.renameSync(tmp, file);
  }
}

module.exports = { DIR, FILES, TOTAL, present, download };
