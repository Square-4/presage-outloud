// moonshine.js: Moonshine base (MIT, 63 MB) through ONNX Runtime, on this computer.
// Besides writing down what it hears, it can say how well a sound fits a given text. That is
// what Speak mode uses: the app knows the answer, so it asks "was it this?", not "what was it?".

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenizer } = require('./tokenizer');

const RATE = 16000;

async function loadMoonshine(dir, threads = 2) {
  const ort = require('onnxruntime-node');
  const opt = { intraOpNumThreads: threads, interOpNumThreads: 1, graphOptimizationLevel: 'all',
    // idle threads must not spin: the face model needs the processor
    extra: { session: { intra_op: { allow_spinning: '0' } } } };
  const json = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const enc = await ort.InferenceSession.create(path.join(dir, 'encoder_model_quantized.onnx'), opt);
  const dec = await ort.InferenceSession.create(path.join(dir, 'decoder_model_merged_quantized.onnx'), opt);
  const tok = tokenizer(json('tokenizer.json')), cfg = json('config.json');
  const heads = cfg.decoder_num_attention_heads, headDim = cfg.hidden_size / heads;
  const bos = cfg.decoder_start_token_id, eos = cfg.eos_token_id;
  const floats = (d, dims) => new ort.Tensor('float32', d, dims);

  // Sound -> what the decoder listens to. Very short sounds are padded; quiet ones are raised.
  async function encode(audio) {
    let peak = 0;
    for (const v of audio) peak = Math.max(peak, Math.abs(v));
    const gain = peak > 0.002 ? Math.min(12, 0.6 / peak) : 1;
    const x = new Float32Array(Math.max(audio.length, RATE));
    for (let i = 0; i < audio.length; i++) x[i] = audio[i] * gain;
    return (await enc.run({ input_values: floats(x, [1, x.length]) }))[enc.outputNames[0]];
  }

  async function logits(heard, rows) {
    const n = rows.length, len = Math.max(...rows.map((r) => r.length)), size = heard.data.length;
    const all = new Float32Array(size * n);
    for (let i = 0; i < n; i++) all.set(heard.data, i * size);
    const ids = BigInt64Array.from(rows.flatMap((r) => [...r, ...Array(len - r.length).fill(eos)]).map(BigInt));
    const feed = {
      input_ids: new ort.Tensor('int64', ids, [n, len]),
      encoder_hidden_states: floats(all, [n, heard.dims[1], heard.dims[2]]),
      use_cache_branch: new ort.Tensor('bool', [false], [1]),
    };
    for (const k of dec.inputNames) if (k.startsWith('past_')) feed[k] = floats(new Float32Array(0), [n, heads, 0, headDim]);
    return (await dec.run(feed, ['logits'])).logits;
  }

  function logProb(d, at, vocab, id) {
    let max = -Infinity, sum = 0;
    for (let i = 0; i < vocab; i++) if (d[at + i] > max) max = d[at + i];
    for (let i = 0; i < vocab; i++) sum += Math.exp(d[at + i] - max);
    return d[at + id] - max - Math.log(sum);
  }

  // log-probability of each text, given the sound
  async function score(heard, texts) {
    const ids = texts.map((t) => tok.encode(t)), out = [];
    for (let from = 0; from < ids.length; from += 8) { // small batches keep memory low
      const part = ids.slice(from, from + 8), g = await logits(heard, part.map((r) => [bos, ...r]));
      const [, len, vocab] = g.dims;
      part.forEach((r, b) => out.push([...r, eos].reduce((s, id, j) => s + logProb(g.data, (b * len + j) * vocab, vocab, id), 0)));
    }
    return out;
  }

  // Free transcription, only to tell the user what was heard instead.
  async function transcribe(heard, max = 14) {
    const ids = [];
    while (ids.length < max) {
      const g = await logits(heard, [[bos, ...ids]]), vocab = g.dims[2], at = (g.dims[1] - 1) * vocab;
      let best = eos;
      for (let i = 0; i < vocab; i++) if (!tok.special.has(i) && g.data[at + i] > g.data[at + best]) best = i;
      if (best === eos) break;
      ids.push(best);
    }
    return tok.decode(ids);
  }

  return { encode, score, transcribe };
}

module.exports = { loadMoonshine, RATE };
