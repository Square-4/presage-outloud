# Out Loud

**Flashcards that stay hidden until you say the answer.**

Out Loud is a desktop flashcard app built on the [Presage SmartSpectra SDK](https://smartspectra.presagetech.com/docs).
Each card's answer sits under fog. You answer out loud, or mouth it silently in a library. The camera sees your lips
move, and when you stop, the fog clears. If you were right, smile: a held smile files the card as known. If you don't
smile within six seconds, the card comes back later in the round. You never type or click, and the microphone is never
used.

Entry for the DEV [Presage SmartSpectra SDK Challenge: Round Two](https://dev.to/challenges/presage-2026-12-09).

## Why it works this way

- **Recall, not recognition.** Ordinary flashcard apps let you flip a card before you have really tried. Trying to
  recall an answer before seeing it (retrieval practice) beats re-reading for long-term memory
  ([Roediger & Karpicke, 2006](https://pubmed.ncbi.nlm.nih.gov/16507066/)). Out Loud will not show the answer until you
  have produced one.
- **Saying it helps.** Words you say aloud are remembered better than words you read silently: the *production
  effect* ([MacLeod et al., 2010](https://uwaterloo.ca/memory-attention-cognition-lab/sites/default/files/uploads/files/jeplmc10-2.pdf)).
  Mouthing helped in that study too, which is why silent mouthing counts.
- **The safe failure.** If the camera misses a smile, the worst case is that you see a card one extra time.

## How it uses SmartSpectra

| Signal (live) | What Out Loud does with it |
|---|---|
| `face.landmarks` | Each set is reduced at once to two numbers: inner-lip gap and mouth width (in eye-distance units, so distance to the camera doesn't matter). Lip **movement** per second says "speaking". The points are then dropped. |
| `face.talking` | Also counts as speaking. Either signal is enough. |
| `face.expression` (HAPPY) | A HAPPY score above your personal threshold, held for 0.45 s, grades the card "got it". |
| validation status | Shown on the camera picture as plain hints ("More light on your face, please"). |

Only `FACE_LANDMARKS`, `TALKING` and `EXPRESSIONS` are requested (`src/renderer/signals.js`). No pulse, breathing or
HRV. Telemetry is off (`enableTelemetry: false`).

**A 12-second calibration** learns your lips: 4 s quiet, 5 s counting aloud, 3 s smiling. Thresholds sit 40% of the way
from your quiet level to your speaking level, and halfway between your neutral and smiling expression. The app then
**scores itself**: how often your counting read as speech and how often sitting still was mistaken for it. After each
round, it reports how many answers your lips revealed on their own and which signal (lip movement or the SDK's talking
flag) saw you speaking.

Why both lip movement and `face.talking`: other builders in this challenge published that `face.talking` alone catches
only a small share of read-aloud frames and misses silent mouthing, while lip movement from landmarks catches both.
Credit to the [Quiet Lectern](https://github.com/SEED-TO-TREE/quiet-lectern) and
[Rehearse](https://github.com/emamira02/rehearse) write-ups, whose published findings (MediaPipe lip indices 13/14, a
HAPPY threshold around 50) shaped the detector. The code here is new.

## Setup (Windows, macOS Apple Silicon, Linux x64)

You need [Node.js 20+](https://nodejs.org) and a webcam.

1. **Get a Presage API key.** Register at [physiology.presagetech.com](https://physiology.presagetech.com/auth/register),
   then copy your SDK API key. (Challenge participants: *Upgrade to Premium* → *Add promotion code* → `PRESAGEDEV26` for
   two free months.)
2. **Install:**
   ```bash
   git clone https://github.com/Square-4/presage-outloud.git
   cd presage-outloud
   npm install
   ```
   `npm install` downloads the SDK's native runtime for every platform (a few hundred MB). Electron downloads its own
   binary on the first `npm start`.
3. **Add your key:** copy `.env.example` to `.env` and paste the key after `PRESAGE_API_KEY=`. `.env` is git-ignored.
4. **Run:**
   ```bash
   npm start
   ```
   Pick a deck, read the camera notice, press **Turn on camera and calibrate**, follow the three prompts, and study.

### No key? Try the interface

- `npm run web` opens a browser-only version at http://127.0.0.1:5178 with **simulated** signals (hold `T` to talk,
  `S` to smile). It never touches a camera and is labelled SIMULATED everywhere.
- **Study with keys only** works in the desktop app without a camera: `Space` reveals, `Y` / `N` grades.

### Keys

`Space` reveal · `Y` or `→` got it · `N` or `←` again · `D` live numbers · `Esc` end the round

### Settings (`.env`)

| Setting | Default | |
|---|---|---|
| `PRESAGE_API_KEY` | (empty) | required for live signals |
| `TELEMETRY` | `off` | `on` shares SDK session summaries with Presage |
| `LITE` | `0` | `1` skips the expression model and reads smiles from mouth width (for slower laptops) |
| `CAMERA_WIDTH` / `CAMERA_HEIGHT` | `640` / `480` | camera size handed to the SDK; try `1280` / `720` if face measurements never arrive |
| `SIMULATE` | `0` | `1` also shows the simulator button |

### Your own decks

Drop a `.txt` file into `decks/`:

```
# title: My deck
# about: one line shown under the title
Question | Answer
Another question :: Another answer
```

Progress uses a Leitner schedule: right answers move a card up a box (due again in 1, 2, 4, 8, 16 days), a miss sends it
back to box 0, and a missed card returns three cards later in the same round.

## Consent and data handling

- **Camera:** off until you press *Turn on camera and calibrate* after reading the notice; off again at the end of each
  round, when you go back, or when you close the app. Video only: the app's permission handler refuses any request that
  includes the microphone, and only the app's own page can ask.
- **Processing:** frames go to the SmartSpectra SDK running on this computer. Out Loud stores no images, video, landmarks
  or signal values. Landmarks become two numbers in memory and are dropped; the meter keeps 4 seconds of lip movement.
  Calibration thresholds are kept in memory only.
- **Stored on disk:** `progress.json` in the app's user-data folder, holding card ids, Leitner boxes and due dates. The
  *Your data* dialog shows the path and has a *Delete my saved progress* button.
- **Network:** the SDK authenticates your API key with Presage, and Presage counts usage credits. SDK telemetry is off
  unless you set `TELEMETRY=on`; per [Presage's telemetry page](https://smartspectra.presagetech.com/docs/telemetry-and-privacy)
  it never includes frames or measured values.
- **AI:** none. Out Loud never calls the SDK's LLM Insights. Presage documents automatic Insights built from pulse, HRV
  and breathing; Out Loud requests none of those, and the study screen shows a running count of any insight packet that
  arrives anyway (it should stay at 0).
- **Not medical, not monitoring.** It decides when to show an answer. No health claims, and it is for the person who
  turned it on.

## Development

```bash
npm test      # detector, calibration, card flow and deck/scheduling unit tests (node:test)
npm run smoke # launches the real Electron app headless-ish, checks both bridges and the decks, quits (no camera)
npm run web   # browser simulator
```

Layout: `main.js` (Electron main, `.env`, IPC, camera permission), `src/preload.js` (SDK bridge + small app API, bundled
by esbuild because sandboxed preloads can't `require` files), `src/renderer/detector.js` (signals → speaking/smiling,
calibration, card state machine), `src/renderer/deck.js` (deck parser, Leitner), `src/renderer/signals.js` (SDK and
simulator sources), `src/renderer/app.js` (screens).

The Electron main/preload wiring follows Presage's
[electron-quickstart](https://github.com/Presage-Security/SmartSpectra/tree/main/nodejs/samples/electron-quickstart).

## License

MIT for this repository's code. The SmartSpectra SDK is Presage's and comes under its own terms via npm.
