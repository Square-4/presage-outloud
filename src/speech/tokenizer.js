// tokenizer.js: the small part of a sentencepiece-style BPE tokenizer that Moonshine needs,
// read straight from the model's tokenizer.json.

'use strict';

function tokenizer(json) {
  const vocab = json.model.vocab;
  const ranks = new Map(json.model.merges.map((m, i) => [Array.isArray(m) ? m.join(' ') : m, i]));
  const byId = [], special = new Set();
  for (const [k, v] of Object.entries(vocab)) byId[v] = k;
  for (const a of json.added_tokens || []) { byId[a.id] = a.content; if (a.special) special.add(a.id); }

  function merge(parts) {
    for (;;) {
      let best = Infinity, at = -1;
      for (let i = 0; i < parts.length - 1; i++) {
        const r = ranks.get(parts[i] + ' ' + parts[i + 1]);
        if (r !== undefined && r < best) { best = r; at = i; }
      }
      if (at < 0) return parts;
      parts.splice(at, 2, parts[at] + parts[at + 1]);
    }
  }

  function encode(text) {
    const out = [];
    for (const p of merge([...('\u2581' + text.replace(/ /g, '\u2581'))])) {
      if (vocab[p] !== undefined) out.push(vocab[p]);
      else for (const b of Buffer.from(p)) out.push(vocab[`<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`]);
    }
    return out;
  }

  const decode = (ids) => ids.filter((i) => !special.has(i)).map((i) => byId[i] || '').join('').replace(/\u2581/g, ' ').trim();
  return { encode, decode, special };
}

module.exports = { tokenizer };
