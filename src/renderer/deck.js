// deck.js: plain-text decks and a small Leitner schedule. Pure logic, tested with node:test.
//
// Deck file format (UTF-8 .txt in the decks/ folder):
//   # title: Human Physiology quick recall
//   # about: one line shown under the title
//   Question text | Answer text
//   Another question :: Another answer
// Blank lines and other lines starting with # are ignored.

'use strict';

const DAY = 24 * 60 * 60 * 1000;
// Box 0 = new or missed (due now). A card you get right moves up one box.
const INTERVAL_DAYS = Object.freeze([0, 1, 2, 4, 8, 16]);
const MAX_BOX = INTERVAL_DAYS.length - 1;

// Small stable hash (FNV-1a) so a card keeps its progress if the deck file is reordered.
function cardId(question) {
  let h = 0x811c9dc5;
  const s = String(question).trim().toLowerCase();
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

function parseDeck(text, fileId) {
  const deck = { id: fileId, title: fileId, about: '', cards: [], skipped: 0 };
  const seen = new Set();
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const sep = line.includes(' | ') ? ' | ' : line.includes(' :: ') ? ' :: ' : line.includes('|') ? '|' : line.includes('::') ? '::' : null;
    if (line.startsWith('#')) {
      // "# title: ..." and "# about: ..." are settings; other "#" lines are comments, unless
      // they hold a card (a question can start with #, like "#include does what? | ...").
      const meta = line.slice(1).trim().match(/^(title|about)\s*:\s*(.+)$/i);
      if (meta) { deck[meta[1].toLowerCase()] = meta[2].trim(); continue; }
      if (!sep || /^#\s/.test(line)) continue;
    }
    if (!sep) { deck.skipped++; continue; }
    const at = line.indexOf(sep);
    const q = line.slice(0, at).trim().replace(/^[-*]\s+/, ''); // Markdown list marker
    const a = line.slice(at + sep.length).trim();
    if (!q || !a) { deck.skipped++; continue; }
    const id = cardId(q);
    if (seen.has(id)) { deck.skipped++; continue; }
    seen.add(id);
    deck.cards.push({ id, q, a });
  }
  return deck;
}

function cardState(progress, deckId, id) {
  return (progress[deckId] && progress[deckId][id]) || null;
}

// Pick up to `max` cards: due cards first (lowest box first), then new cards in file order.
function buildSession(deck, progress, now, max = 12) {
  const due = [], fresh = [];
  for (const c of deck.cards) {
    const st = cardState(progress, deck.id, c.id);
    if (!st) fresh.push(c);
    else if (st.due <= now) due.push({ c, box: st.box, due: st.due });
  }
  due.sort((x, y) => x.box - y.box || x.due - y.due);
  const picked = due.map((d) => d.c).concat(fresh).slice(0, max);
  return picked;
}

function countDue(deck, progress, now) {
  let due = 0, fresh = 0;
  for (const c of deck.cards) {
    const st = cardState(progress, deck.id, c.id);
    if (!st) fresh++;
    else if (st.due <= now) due++;
  }
  return { due, fresh, total: deck.cards.length };
}

// Due at the start of the local day, n days from now: a card graded at 9 pm is due the next
// morning, not at 9 pm. Calendar days, so daylight-saving changes don't shift it.
function addLocalDays(now, n) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

// Returns a new progress object; never mutates the input.
function grade(progress, deckId, id, got, now) {
  const prev = cardState(progress, deckId, id);
  const box = got ? Math.min(MAX_BOX, (prev ? prev.box : 0) + 1) : 0;
  const next = { ...progress, [deckId]: { ...(progress[deckId] || {}) } };
  next[deckId][id] = { box, due: box === 0 ? now : addLocalDays(now, INTERVAL_DAYS[box]) };
  return next;
}

// In-session queue: a missed card comes back `gap` cards later, at most `maxTries` times.
class SessionQueue {
  constructor(cards, { gap = 3, maxTries = 3 } = {}) {
    this.queue = cards.map((c) => ({ card: c, tries: 0 }));
    this.gap = gap; this.maxTries = maxTries;
    this.done = [];         // { card, tries, got, spokenFirst }
    this.total = cards.length;
  }
  get current() { return this.queue[0] ? this.queue[0].card : null; }
  get remaining() { return this.queue.length; }
  answer(got, spokenFirst) {
    const item = this.queue.shift();
    if (!item) return;
    item.tries++;
    if (got || item.tries >= this.maxTries) {
      this.done.push({ card: item.card, tries: item.tries, got, spokenFirst: !!spokenFirst && (item.spokenAll !== false) });
    } else {
      if (!spokenFirst) item.spokenAll = false;
      this.queue.splice(Math.min(this.gap, this.queue.length), 0, item);
    }
  }
  summary() {
    const firstTry = this.done.filter((d) => d.got && d.tries === 1).length;
    const later = this.done.filter((d) => d.got && d.tries > 1).length;
    const missed = this.done.filter((d) => !d.got).length;
    const spoken = this.done.filter((d) => d.spokenFirst).length;
    return { cards: this.done.length, firstTry, later, missed, spoken };
  }
}

module.exports = { DAY, INTERVAL_DAYS, MAX_BOX, addLocalDays, cardId, parseDeck, buildSession, countDue, grade, SessionQueue };
