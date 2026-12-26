# Out Loud

**Flashcards that stay hidden until you say the answer.**

Out Loud is a desktop flashcard app built on the [Presage SmartSpectra SDK](https://smartspectra.presagetech.com/docs).
Each card's answer sits under fog, and only your own mouth can clear it. If you were right, smile: a held smile files
the card as known. If you don't smile within twelve seconds, the card comes back later in the round. You never type or
click. There are two ways to answer:

- **Speak** (camera + microphone): the card opens only when the right answer is *heard* while the camera sees
  *your* lips saying it. Mumbling doesn't open it. Neither does a friend, or a phone, saying the answer for you.
- **Silent** (camera only): for a library. Mouth the answer; when your lips stop, the fog clears and you judge yourself.

**[Try to cheat it in your browser](https://square-4.github.io/presage-outloud/)**: no camera, no install. The signals there are
simulated, but the page runs the app's real Speak-mode rule (`src/renderer/words.js`).

Entry for the DEV [Presage SmartSpectra SDK Challenge: Round Two](https://dev.to/challenges/presage-2026-12-09).

![Answering a card: the lips are moving, the SDK's talking flag is on, the answer is still fogged](docs/answering.png)

| Calibration and self-check | Answer revealed |
|---|---|
| ![](docs/calibration.png) | ![](docs/revealed.png) |

*Screenshots from a test run in which a recorded video stood in for the webcam and a synthetic voice for the microphone
(`OUTLOUD_TEST_VIDEO`, `OUTLOUD_TEST_AUDIO`). The preview is
the SDK's face points, never the picture.*

## Why it works this way

- **Recall, not recognition.** Ordinary flashcard apps let you flip a card before you have really tried. Trying to
  recall an answer before seeing it (retrieval practice) beats re-reading for long-term memory
  ([Roediger & Karpicke, 2006](https://pubmed.ncbi.nlm.nih.gov/16507066/)). Out Loud will not show the answer until you
  have produced one.
- **Saying it helps.** Words you say aloud are remembered better than words you read silently: the *production
  effect* ([MacLeod et al., 2010](https://uwaterloo.ca/memory-attention-cognition-lab/sites/default/files/uploads/files/jeplmc10-2.pdf)).
  Mouthing helped in that study too, which is why silent mouthing counts.
- **The safe failure.** If the camera misses a smile, the worst case is that you see a card one extra time.
- **What it can't know.** In Silent mode Out Loud sees that you answered, not what you said, so you are the judge, as
  with paper flashcards. In Speak mode it checks the words, and it can mishear: `Space` then `Y` overrules it. In both,
  smiling alone doesn't open a card, a smile only counts if it starts after the reveal, and for a moment
  after each grade `N` takes back a smile you didn't mean (or `Y` a missed one).

## How it uses SmartSpectra

| Signal (live) | What Out Loud does with it |
|---|---|
| `face.landmarks` | Each set is reduced at once to two numbers: inner-lip gap (averaged over five point pairs) and mouth width (in eye-distance units, so distance to the camera doesn't matter). Lip **movement** per second says "speaking". The points are then dropped. |
| `face.talking` | Also counts as speaking: either signal is enough to start an answer, and if only one of them still says "talking" after you stop, the answer opens a little later instead of staying hidden. In Speak mode it never vouches that it was you: only the lip points do. |
| `face.expression` (HAPPY) | A HAPPY score above your personal threshold, held for 0.7 s, grades the card "got it". While the answer is hidden it does the opposite job: lip movement that turns out to be a smile is not an answer. |
| validation status | Shown on the preview as plain hints ("More light on your face, please"). |

Only `FACE_LANDMARKS`, `TALKING` and `EXPRESSIONS` are requested (`src/sdk-host.js`). No pulse, breathing or HRV.
Telemetry is off (`enableTelemetry: false`).

### Speak mode: two sensors have to agree

![The right answer was heard, but the lips on camera were still, so the card stays fogged](docs/not-your-lips.png)

A microphone alone can be fooled by anyone in the room, and a camera alone can't tell an answer from a mumble. Speak
mode needs both at the same moment (`src/renderer/words.js`):

1. **Was it the answer?** A small speech model, [Moonshine base](https://huggingface.co/onnx-community/moonshine-base-ONNX)
   (MIT), runs through ONNX Runtime in its own process (`src/speech-host.js`). It is not asked "what was said?" but "how
   well does this sound fit this card's answer?" (`src/speech/matcher.js`). Each spoken form of the answer ("sinoatrial
   node", "S A node"; "one twenty over eighty") is scored against your sound and against silence; the gain is the fit. That
   survives accents: "synodrile node" would fail a transcript, but the sound still fits *sinoatrial node* far better than
   anything else. For numbers, the nearby numbers compete, so 216 doesn't pass for 206.
2. **Was it you?** SmartSpectra's lip points must have been moving for at least 35% of some one second of that phrase
   (one second, because room noise can stretch a phrase around a short answer). If not, the card stays shut: "I heard the
   right answer, but your lips weren't moving." The SDK's talking flag doesn't count here: in the author's logged rounds it
   was often on over still lips. Counting it, 175 of 1,552 two-second stretches with a still mouth would have passed;
   lip points alone let 55 through.

After `Space`, a smile doesn't count until the answer has been heard. If there is no microphone, the round carries on in
Silent mode and says so. `M` switches between the two during a round.

Measured on computer-made voices with Indian, Filipino and Kenyan accents plus room noise (not real speakers): 56 of 58
right answers accepted, and 1 of 263 other phrases opened a card it shouldn't. The cut-off was chosen on part of the
biology clips; the capitals clips (22 of 23, 1 of 127) were not used for it. A first version used Windows' built-in
recognizer, which got 27 of 45 on the same kind of voices, so it was replaced.

### Where the SDK runs, and why

The SDK runs in its own background process (`src/sdk-host.js`, an Electron `utilityProcess`) and **opens the webcam
itself** (`useCamera`). Frames go from the camera straight into the SDK; the app window never receives video. What the
window gets is the decoded face metrics, and its preview draws the 468 face points the SDK found (with the mouth
outlined and enlarged), not your picture. The API key stays in the main and background processes; the window only gets it if the app has to
fall back to the window camera.

This was not the first design. The first version used the SDK's renderer entry point (`useMediaStream`): the window
opens the camera and streams every frame to the SDK. On the laptop it was built on (Intel i5-7200U, 2 cores, 8 GB) that
path delivered **5 to 17 frames a second** to the SDK, even with a perfect 30 fps test video standing in for the camera,
and the SDK stopped with `SustainedLowFrameRate` (it needs about 25). The window itself was mostly idle; the cost was
moving ~36 MB/s of frames between processes. Measured with the same video, the SDK on its own handled about 23 frames
a second. So capture moved into the SDK's process. The browser path is still there as a fallback (`CAMERA=browser`),
and the app switches to it by itself if the native camera won't open.

Other things learned by testing on that laptop:

- The SDK re-checks usage credits with Presage during a session. On a slow, jittery connection this can end a session
  with `NetworkError`; Out Loud restarts after that, and after a stalled camera (`TimestampGap`), at most twice. After `SustainedLowFrameRate` it does **not**
  restart on its own, as Presage's docs ask, and tells you why instead.
- On a busy laptop, readings can reach the window seconds late and several at once. Cards are judged by when the
  camera saw something, not when the reading arrived, and the preview says so when tracking falls behind.
- Lip movement per second shrinks when fewer frames arrive, so the window stretches to hold at least four face sets,
  and calibration relies on the speaking/quiet ratio (it stayed above 2x even at 4 frames a second on a recorded
  speaker) rather than a fixed margin.

**A short calibration** learns your lips: open your mouth wide once, then 4 s quiet, 6 s counting and 4 s smiling, with a
3-2-1 before each. Thresholds sit 30% of the way
from your quiet level to your speaking level, and halfway between your neutral and smiling expression. The app then
**scores itself**: how often your counting read as speech and how often sitting still was mistaken for it. After each
round, it reports how many answers opened by themselves and which signal (lip movement or the SDK's talking
flag) saw you speaking.

Why both lip movement and `face.talking`: other builders in this challenge published that `face.talking` alone catches
only a small share of read-aloud frames and misses silent mouthing, while lip movement from landmarks catches both.
Credit to the [Quiet Lectern](https://github.com/SEED-TO-TREE/quiet-lectern) and
[Rehearse](https://github.com/emamira02/rehearse) write-ups, whose published findings (MediaPipe lip indices such as 13/14, a
HAPPY threshold around 50) shaped the detector. The code here is new.

## Setup (Windows, macOS Apple Silicon, Linux x64)

You need [Node.js 22.12+](https://nodejs.org) (Electron 43 requires it) and a webcam.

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
   Speak mode needs its speech model once: press *Download the speech model* (67 MB from Hugging Face, one fixed version,
   checksums verified, stored in `models/`). Silent mode doesn't need it.
   Pick a deck, read the camera notice, choose Speak or Silent, press the **Turn on camera** button, follow the
   prompts, and study.

### No key? Try the interface

- `npm run web` opens a browser-only version at http://127.0.0.1:5178 with **simulated** signals (hold `T` to move
  your lips, `S` to smile, `H` to "say" the right answer). It never touches a camera or a microphone and is labelled
  SIMULATED everywhere. Press `H` without `T` to see a stranger's voice refused.
- **Study with keys only** works in the desktop app without a camera: `Space` reveals, `Y` / `N` grades.

### Keys

`Space` reveal · `Y`, `→` or `Enter` got it · `N`, `←` or `Backspace` again · `M` Speak / Silent · `D` live numbers · `Esc` end the round

### Slow laptop, late readings

The face model is heavy: on the 2-core laptop this was built on it takes about 75 ms of processor time per frame, or
1.7 cores at 22 frames a second. When the computer can't keep up, readings arrive late or thin out. Calibration and
cards go by the time the camera saw something, not when the reading arrived. If tracking falls behind or loses your
face, the card says so, and `Space` always shows the answer. If calibration can't read you, you can carry on with
standard settings. Before calibrating, Out Loud asks you to open your mouth wide and waits until the camera has really
seen it: a blurred picture, or a face seen at a steep angle, can flatten the lips while the SDK still reports a good face, with no
warning. If that happens it says how to sit, and Speak mode offers *Continue by sound only*. If the SDK gets stuck
repeating one set of face points, Out Loud notices and restarts it. The
counting step also waits (up to 18 s) until it has seen your lips move. What helps: a clean lens, the camera at eye height, facing you
straight from about an arm's length, light on your face, the charger in and the browser closed.

### Practice log

`npm run practice` (or `PRACTICE_LOG=1` in `.env`) runs the same app and also writes a file per run (numbers, and the words the check heard) to
`logs/`: lip and jaw movement, face size, smile score, frame rate, which phrase the word check
matched, and when each card opened. No images, no sound and no face points. It is off by
default, git-ignored, keeps the newest 20 runs, and you can delete the folder any time.

### Settings (`.env`)

| Setting | Default | |
|---|---|---|
| `PRESAGE_API_KEY` | (empty) | required for live signals |
| `TELEMETRY` | `off` | `on` shares SDK session summaries with Presage |
| `LITE` | `0` | `1` skips the expression model and reads smiles from mouth width (if that metric isn't available to you; it barely saves processor time) |
| `PRACTICE_LOG` | `0` | `1` writes a log of each run (numbers, and the words the check heard) to `logs/` |
| `CAMERA_WIDTH` / `CAMERA_HEIGHT` | `640` / `480` | camera size handed to the SDK; try `1280` / `720` if face measurements are weak |
| `CAMERA` | `native` | `browser` makes the window open the camera and stream frames to the SDK (slower; used automatically if the native camera fails) |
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

- **Camera:** off until you press the *Turn on camera* button after reading the notice; off again at the end of each
  round, when you go back, or when you close the app (the background SDK process is stopped). The SDK
  captures video only.
- **Microphone:** off, unless you choose Speak, where the button says "Turn on camera and microphone". It then runs
  only while the camera does; at any other time the permission handler refuses the microphone. The window passes the
  sound to a background process on this computer, which checks each phrase against the card's answer and forgets it.
  Sound is never recorded, saved or sent.
- **Processing:** frames go from the camera into the SmartSpectra SDK in a background process on this computer. The
  app window never receives video; it shows the face points instead. Out Loud stores no images, video or landmarks, and
  no signal values unless you switch on the practice log. Each landmark set becomes two numbers in memory and is dropped (the newest set is kept only to draw
  the preview); the meter keeps 4 seconds of lip movement. Calibration thresholds are kept in memory only.
- **Stored on disk:** `progress.json` in the app's user-data folder, holding card ids, Leitner boxes and due dates. The
  *Your data* dialog shows the path and has a *Delete my saved progress* button. The optional
  practice log (off by default) writes numbers and the words the check heard to `logs/`; the same dialog says so when it is on.
- **Network:** the SDK authenticates your API key with Presage, and Presage counts usage credits. SDK telemetry is off
  unless you set `TELEMETRY=on`; per [Presage's telemetry page](https://smartspectra.presagetech.com/docs/telemetry-and-privacy)
  it never includes frames or measured values.
- **AI services:** none. Speech is checked on your computer by the downloaded model. Out Loud never calls the SDK's LLM Insights. Presage documents automatic Insights built from pulse, HRV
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

Testing without a webcam: `OUTLOUD_TEST_VIDEO=C:/path/clip.avi npm start` makes the background SDK read a video file
instead of the camera (the Windows build reads MJPEG `.avi`; it would not open H.264 `.mp4`). `OUTLOUD_DEBUG_FILE=<path>`
writes diagnostics (frames accepted per second, thresholds, card events) to a file. `OUTLOUD_TEST_AUDIO=<path>`
(16 kHz mono WAV) stands in for the microphone.

Layout: `main.js` (Electron main, `.env`, IPC, background SDK process, camera permission), `src/sdk-host.js` (the SDK
with native camera capture, in a `utilityProcess`), `src/preload.js` (SDK bridge + small app API, bundled by esbuild
because sandboxed preloads can't `require` files), `src/renderer/detector.js` (signals → speaking/smiling, calibration,
card state machine), `src/renderer/words.js` and `answers.js` (Speak mode's rule and spoken forms), `src/renderer/mic.js` (microphone),
`src/speech-host.js` and `src/speech/` (phrase cutting, Moonshine, matching, model download), `src/renderer/deck.js` (deck parser, Leitner), `src/renderer/signals.js` (native, browser and
simulator sources), `src/renderer/app.js` (screens).

The Electron main/preload wiring follows Presage's
[electron-quickstart](https://github.com/Presage-Security/SmartSpectra/tree/main/nodejs/samples/electron-quickstart).

## License

MIT for this repository's code. The SmartSpectra SDK is Presage's and comes under its own terms via npm.
Moonshine (Useful Sensors) and ONNX Runtime are MIT-licensed; the model is downloaded, not included here.
