// matcher.js: was this sound the answer on the card?
//
// Every text is scored twice: given the sound, and given silence (how likely the model finds the
// words by themselves). fit = how much of the silence surprise the sound explains away:
//   0 = the sound tells us nothing about these words, 1 = it explains them completely.
// Common words get no free pass, and an accent that makes the plain transcript come out wrong
// still raises the fit of the words that were really said.

'use strict';

const FIT = 0.52;            // see README "Speak mode" for how this was measured
const SURE = 0.7;            // below this, first check that it wasn't plainly another answer of the deck
const MAX_FORMS = 6;
const LEADS = ['um', 'the', "it's the", 'it is'];

const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]+/g, ' ').replace(/^(?:\s*(?:um|uh|er|the|a|an|it s|its|it is|i think)\s+)+/, '').replace(/\s+/g, ' ').trim();

class Matcher {
  constructor(model) { this.model = model; this.quiet = null; this.base = new Map(); }

  async baseline(texts) {
    if (!this.quiet) {
      const hiss = new Float32Array(32000);
      let r = 1;
      for (let i = 0; i < hiss.length; i++) { r = (r * 16807) % 2147483647; hiss[i] = (r / 2147483647 - 0.5) * 0.004; }
      this.quiet = await this.model.encode(hiss);
    }
    const missing = [...new Set(texts)].filter((t) => !this.base.has(t));
    if (missing.length) (await this.model.score(this.quiet, missing)).forEach((v, i) => this.base.set(missing[i], v));
  }

  async fits(heard, texts) {
    await this.baseline(texts);
    const got = await this.model.score(heard, texts);
    return texts.map((text, i) => ({ text, lp: got[i], fit: 1 - got[i] / this.base.get(text) }));
  }

  // answers: { cardId: [spoken forms] }, near: { cardId: { right: '206', others: ['205', ...] } }
  async match(audio, card, answers, near) {
    const forms = (answers[card] || []).slice(0, MAX_FORMS);
    if (!forms.length) return null;
    const heard = await this.model.encode(audio);
    let best = (await this.fits(heard, forms)).sort((a, b) => b.fit - a.fit);
    if (best[0].fit < FIT && best[0].fit > FIT - 0.3) { // "um, the liver": the lead-in words count against a good answer
      best = best.concat(await this.fits(heard, best.slice(0, 2).flatMap((f) => LEADS.map((l) => `${l} ${f.text}`)))).sort((a, b) => b.fit - a.fit);
    }
    const top = best[0], n = near && near[card];
    let rival = null;
    if (top.fit >= FIT && n && n.others.length) { // 216 sounds like 206: the closest number must be the right one
      const s = await this.model.score(heard, [n.right, ...n.others]);
      const at = s.indexOf(Math.max(...s));
      if (at > 0) rival = n.others[at - 1];
    }
    if (top.fit >= SURE && !rival) return { id: card, fit: top.fit, text: top.text };
    const text = await this.model.transcribe(heard);
    const other = Object.keys(answers).find((id) => id !== card && answers[id].some((f) => norm(f) && norm(f) === norm(text)));
    if (top.fit >= FIT && !rival && !other) return { id: card, fit: top.fit, text: top.text };
    return { id: other || '*', fit: top.fit, text: rival || text };
  }
}

module.exports = { Matcher, FIT, norm };
