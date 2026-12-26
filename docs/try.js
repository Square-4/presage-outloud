"use strict";
(() => {
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __commonJS = (cb, mod) => function __require() {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  };

  // src/renderer/words.js
  var require_words = __commonJS({
    "src/renderer/words.js"(exports, module) {
      "use strict";
      var WORDS = Object.freeze({
        // The lips must move for burstShare of some one second of the phrase. Not of the whole phrase: room noise can
        // stretch it to 5 s around a one-second answer. Not the SDK's talking flag: it is often on over still lips.
        burstMs: 1e3,
        burstShare: 0.35,
        marginMs: 250,
        // sound and picture never line up exactly
        waitLipsMs: 4e3,
        // camera readings can arrive late on a busy laptop
        keepLipsMs: 2e4,
        soundOnly: false
        // the camera can't read these lips: go by the words alone (the screen says so)
      });
      var WordCheck2 = class {
        constructor(opts = {}) {
          this.o = { ...WORDS, ...opts };
          this.lips = [];
          this.setCard(null, 0);
        }
        setCard(id, now) {
          this.card = id;
          this.since = now;
          this.pending = null;
        }
        // One camera reading: were the lips (the points, not the talking flag) moving at time t?
        sawLips(t, moving) {
          this.lips.push({ t, moving: !!moving });
          while (this.lips.length && this.lips[0].t < t - this.o.keepLipsMs) this.lips.shift();
        }
        // One phrase from the word check (src/speech/matcher.js already decided whose words they are):
        // { k: 'heard', for: cardId, start, ms, alts: [[cardId | '*', fit, text]] }
        heard(msg2, now) {
          const top = msg2 && msg2.alts && msg2.alts[0];
          if (!this.card || !top || msg2.for && msg2.for !== this.card) return null;
          let end = msg2.start + msg2.ms;
          if (!(now - end > -500 && now - end < 8e3)) end = now - 900;
          const start = end - msg2.ms;
          if (end < this.since) return null;
          const [id, conf, text] = top;
          if (id === this.card) {
            this.pending = { start, end, conf, text, at: now };
            return null;
          }
          return { type: id === "*" ? "unclear" : "other", text, conf };
        }
        // Decides a matched phrase as soon as the camera readings for that moment are in.
        tick(now) {
          const p = this.pending;
          if (!p) return null;
          if (this.o.soundOnly) {
            this.pending = null;
            return { type: "right", text: p.text, conf: p.conf, share: null };
          }
          const newest = this.lips.length ? this.lips[this.lips.length - 1].t : -Infinity;
          if (newest < p.end && now - p.at < this.o.waitLipsMs) return null;
          this.pending = null;
          const seen = this.lips.filter((x) => x.t >= p.start - this.o.marginMs && x.t <= p.end + this.o.marginMs);
          const share = seen.length ? this._burst(seen) : null;
          const type = share == null ? "nolips" : share >= this.o.burstShare ? "right" : "notyou";
          return { type, text: p.text, conf: p.conf, share };
        }
        // The largest share of lip movement within any one second of these readings.
        _burst(seen) {
          let best = 0;
          const last = seen.length ? seen[seen.length - 1].t : 0;
          for (let i = 0; i < seen.length; i++) {
            if (i && last - seen[i].t < this.o.burstMs * 0.8) break;
            const w = seen.filter((x) => x.t >= seen[i].t && x.t < seen[i].t + this.o.burstMs);
            if (w.length >= Math.min(4, seen.length)) best = Math.max(best, w.filter((x) => x.moving).length / w.length);
          }
          return best;
        }
      };
      module.exports = { WordCheck: WordCheck2, WORDS };
    }
  });

  // src/try/try.js
  var { WordCheck } = require_words();
  var CARDS = [
    { q: "Which hormone lowers blood glucose?", a: "Insulin", say: "insulin" },
    { q: "Which structure is the natural pacemaker of the human heart?", a: "The sinoatrial (SA) node", say: "sinoatrial node" },
    { q: "What is the capital of Australia?", a: "Canberra", say: "canberra" }
  ];
  var ACTS = {
    mumble: { who: "You", text: () => "mmm hmm brrble", lips: true, words: false },
    phone: { who: "Your phone", text: (c) => c.say, lips: false, words: true },
    say: { who: "You", text: (c) => c.say, lips: true, words: true }
  };
  var PHRASE_MS = 1100;
  var STEP_MS = 40;
  var CHECK_MS = 450;
  var $ = (id) => document.getElementById(id);
  var check = new WordCheck();
  var at = 0;
  var act = null;
  var open = false;
  var stopped = 0;
  var busy = false;
  var trace = new Array(90).fill(0.05);
  function lamp(id, state, text) {
    $(id).className = "lamp " + state;
    $(id + "-text").textContent = text;
  }
  function idle() {
    lamp("words", "", "Listening");
    lamp("lips", "", "Watching");
  }
  function msg(html) {
    $("msg").innerHTML = html;
  }
  function buttons() {
    for (const k of Object.keys(ACTS)) $("do-" + k).disabled = busy || open;
    $("do-smile").hidden = !open;
    $("acts").hidden = open;
    $("do-smile").disabled = busy;
  }
  function show(i) {
    at = i % CARDS.length;
    open = false;
    busy = false;
    act = null;
    const c = CARDS[at];
    $("q").textContent = c.q;
    $("a").textContent = c.a;
    $("a").setAttribute("aria-hidden", "true");
    $("card").className = "card";
    $("fog").textContent = "Say it. I'm listening and watching.";
    $("bubble").hidden = true;
    $("mouth").classList.remove("smile");
    check.setCard("c" + at, Date.now());
    idle();
    buttons();
    msg(i ? "New card. Try to get the answer without knowing it." : "Try to open this card. Start by cheating.");
  }
  function play(name) {
    if (busy || open) return;
    const a = ACTS[name], c = CARDS[at], t0 = Date.now();
    busy = true;
    act = { ...a, t0 };
    buttons();
    idle();
    msg("");
    $("bubble").hidden = false;
    $("bubble").className = "bubble " + name;
    $("bubble").textContent = `${a.who}: \u201C${a.text(c)}\u201D`;
    setTimeout(() => {
      act = null;
      setTimeout(() => {
        const now = Date.now(), id = "c" + at;
        const direct = check.heard({ k: "heard", for: id, start: t0, ms: PHRASE_MS, alts: [[a.words ? id : "*", a.words ? 0.8 : 0.1, a.text(c)]] }, now);
        decide(direct || check.tick(now), a);
      }, CHECK_MS);
    }, PHRASE_MS);
  }
  function decide(r, a) {
    busy = false;
    $("bubble").hidden = true;
    const right = r && r.type === "right", stranger = r && r.type === "notyou";
    lamp("words", right || stranger ? "yes" : "no", right || stranger ? "Right answer" : "Not the answer");
    lamp("lips", a.lips ? "yes" : "no", a.lips ? "Moving" : "Still");
    if (right) {
      open = true;
      $("card").className = "card revealed";
      $("a").removeAttribute("aria-hidden");
      msg("Right words, from your own lips. <b>Smile if you got it!</b>");
    } else {
      stopped++;
      $("count").textContent = stopped === 1 ? "1 cheat stopped" : `${stopped} cheats stopped`;
      $("card").className = "card nope";
      msg(stranger ? "I heard the right answer, but <b>your lips weren't moving</b>. Say it yourself." : "I saw you talking, but <b>I didn't hear the answer</b>.");
    }
    buttons();
    if (open) $("do-smile").focus();
  }
  function smile() {
    if (busy || !open) return;
    busy = true;
    buttons();
    $("mouth").classList.add("smile");
    $("card").className = "card revealed got";
    msg("Got it. The card comes back tomorrow.");
    setTimeout(() => show(at + 1), 1700);
  }
  setInterval(() => {
    const now = Date.now(), moving = !!(act && act.lips);
    check.sawLips(now, moving);
    const gap = moving ? 0.35 + 0.6 * Math.abs(Math.sin((now - act.t0) / 95) * Math.cos((now - act.t0) / 240)) : 0.05 + Math.random() * 0.03;
    trace.push(gap);
    trace.shift();
    $("inner").setAttribute("ry", (1 + gap * 15).toFixed(1));
    $("outer").setAttribute("ry", (13 + gap * 13).toFixed(1));
    $("trace").setAttribute("points", trace.map((v, i) => `${(i / (trace.length - 1) * 200).toFixed(1)},${(38 - v * 34).toFixed(1)}`).join(" "));
  }, STEP_MS);
  for (const k of Object.keys(ACTS)) $("do-" + k).onclick = () => play(k);
  $("do-smile").onclick = smile;
  show(0);
})();
