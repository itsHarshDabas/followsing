# FollowSing

Karaoke where the music follows the singer.

This repo has the first two pieces:

1. **`prep/prep.py`** takes a song you own and your own `.lrc` lyrics. It splits the vocals from the music with Demucs, aligns each lyric word to the vocal stem with WhisperX, and writes `song.json`.
2. **`web/`** is a React + Vite karaoke page. It plays the instrumental through Web Audio and lights up each word as it's sung.

3. **Live voice** (`web/src/audio/mic.*`): press **M** and the page listens to your mic, shows your pitch as a live trace and tells you when you're singing. The analysis runs in an AudioWorklet on the audio thread.
4. **Follow mode** (`web/src/audio/follow.js`, `dsp/`): the page tracks where you are in the song by matching your pitch to the original singer's melody, then speeds the music up, slows it down (without changing its pitch), waits when you stop, and comes back in when you start the line again.

Everything runs on your machine. No audio or lyrics are uploaded anywhere, and the repo ships no copyrighted material: the demo song is synthesized by `prep/make_demo.py` and the demo lyrics are original.

<p align="center"><em>Dark stage, drifting colour, one line in focus, each word filling as it's sung.</em></p>

---

## Quick start (demo only)

```bash
cd web
npm install
npm run dev
```

Open the URL Vite prints (usually http://localhost:5173) and press **Space**.

---

## Setup for your own songs

You need **Node 18+**, **Python 3.10–3.12** and **ffmpeg**.

### 1. ffmpeg

| OS | Command |
|---|---|
| macOS | `brew install ffmpeg` |
| Windows | `winget install Gyan.FFmpeg` (then open a new terminal) |
| Ubuntu / Debian | `sudo apt install ffmpeg` |

Check it with `ffmpeg -version`.

### 2. Python environment

```bash
# from the repo root
python3 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r prep/requirements.txt
```

This installs PyTorch, Demucs and WhisperX (a few GB the first time). On the first run, Demucs and the alignment model also download their weights. After that everything works offline.

> WhisperX is optional. If it isn't installed, or alignment fails, `prep.py` falls back to the line timings from your `.lrc` and spreads each line's words evenly. The page still works and still highlights word by word, just less precisely.

### 3. Web page

```bash
cd web
npm install
```

---

## Add a song (example: "Arz Kiya Hai")

### From the page (easiest)

1. Start the page with `cd web && npm run dev` (the add-song button needs the dev server: it runs prep on your machine).
2. Press **L** (or the song button at the top right), then **+ Add a song**.
3. Pick your audio file and your `.lrc` (or paste the lyrics). Title and artist are filled in from the `.lrc` tags when it has them.
4. Press **Prepare song**. The log shows each step; a 4-minute song takes a few minutes on a laptop CPU. When it finishes, the song opens.

Your files are copied to `my-songs/<song>/` and prep writes `web/public/songs/<song>/`. Git ignores both. The page finds Python in `.venv/` (or `venv/`) at the repo root, else `python3` on your PATH; set `FOLLOWSING_PYTHON=/path/to/python` to use another one.

The library (**L**) lists every song you've prepared. Hover a song and press × to remove it from the library; your own files in `my-songs/` are kept.

### From the terminal

1. Put your audio file and your `.lrc` in `my-songs/` at the repo root.

   ```
   my-songs/
     arz-kiya-hai.mp3
     arz-kiya-hai.lrc
   ```

2. Run prep from the repo root:

   ```bash
   python prep/prep.py \
     --audio my-songs/arz-kiya-hai.mp3 \
     --lrc   my-songs/arz-kiya-hai.lrc \
     --title "Arz Kiya Hai" --artist "Anuv Jain"
   ```

   This writes `web/public/songs/arz-kiya-hai/` containing `instrumental.wav`, `vocals.wav` and `song.json`, and adds the song to the library.

3. Reload the page and pick the song with **L**, or go straight to `http://localhost:5173/#/arz-kiya-hai`.

On a laptop CPU, Demucs takes roughly 1–3× the song's length. A GPU is much faster.

### Hindi / Urdu lyrics

The aligner needs an acoustic model that knows your lyrics' alphabet. `prep.py` checks which script your `.lrc` is written in and picks one:

| Your `.lrc` is written in | Model used | Example |
|---|---|---|
| Romanized (Latin letters) | English wav2vec2 (`en`) | `arz kiya hai` |
| Devanagari | Hindi wav2vec2 (`hi`) | `अर्ज़ किया है` |
| Urdu (Nastaliq / Arabic script) | Urdu wav2vec2 (`ur`) | `عرض کیا ہے` |

Romanized Hindi aligns well with the English model, because it maps Latin letters to sounds. If a romanized song still drifts, try `--language hi` with a Devanagari `.lrc`, or pass any Hugging Face wav2vec2 CTC model with `--align-model`.

The page uses Noto Sans Devanagari and Noto Nastaliq Urdu, and switches to right-to-left for Urdu-script lyrics.

### Useful flags

| Flag | What it does |
|---|---|
| `--align lrc` | Skip WhisperX and use the `.lrc` timings only |
| `--language hi` | Force the alignment language (`auto` by default) |
| `--offset 0.25` | Shift all lyrics later by 0.25 s (negative = earlier) |
| `--stems-dir DIR` | Use stems you made elsewhere (`DIR/vocals.wav` + `DIR/no_vocals.wav`) |
| `--resplit` | Run Demucs again (re-runs normally reuse the last stems) |
| `--device cuda` | `auto`, `cpu`, `cuda` or `mps` |
| `--web-format flac` | Smaller lossless instrumental instead of WAV |
| `--id my-name` | Folder / URL name (defaults to a slug of the title) |

Run `python prep/prep.py --help` for the full list.

---

## The `.lrc` format

See [`examples/template.lrc`](examples/template.lrc). In short:

```
[ti:Song Title]
[ar:Artist]
[00:12.40]First lyric line
[00:17.85]Second lyric line
[00:28.00]                     <- empty stamped line = instrumental break
```

The parser also handles several stamps on one line (`[00:10.00][01:20.00]chorus`), `[offset:±ms]`, and enhanced word stamps (`<00:12.40>word`). If every line already has word stamps, alignment is skipped.

---

## How the page stays in sync

* **The audio clock is the only clock.** `PlaybackEngine` (`web/src/audio/engine.js`) plays the decoded instrumental through a time-stretching AudioWorklet that reports "at AudioContext time *t* the song is at *p*, moving at rate *r*" every few milliseconds. Song position is extrapolated from the latest report and adjusted for output latency, so the lyrics match what you hear, not a timer.
* **React stays off the audio path.** React renders the lyric lines once per song. A single `requestAnimationFrame` loop in `App.jsx` reads the clock and calls `update(t)` on the lyrics, transport and visualizer. Those update the DOM directly through refs (a CSS `--p` variable per word drives the fill), so nothing re-renders during playback.
* **Play, pause and seek** are messages to the worklet, which fades out and in so nothing clicks.

Controls: **L** your songs · **M** mic on/off · **F** follow on/off · **Space** play/pause · **← →** ±5 s · **↑ ↓** previous/next line · click a lyric line to jump to it · drag the bar to seek.

---

## Follow mode: the music follows you

Turn the mic on (**M**) with headphones and press play. When the song has a vocal stem (`vocals.wav`, which prep makes), the voice panel shows the original melody as a soft ribbon ahead of your own pitch line, and **Follow me** is on (toggle with **F**).

* **Sing slower or faster** and the music eases to your pace within a couple of seconds, between 0.6× and 1.5×. Its pitch stays the same.
* **Breathe, skip a note, come in a little late**: the music keeps going. Breaths are not stops.
* **Stop singing** where the song expects a voice, and after about 1.6 s the music pauses: *Waiting for you*. When you sing again it carries on from where you stopped. Only if you'd barely started the line (under 2 s in) does it come back in from the start of the line, with you.
* **Skip ahead** and it jumps forward once it's sure (about half a second). Jumping *back* (which replays lyrics) only happens if you're clearly 2.5 s or more behind for over a second, and never twice within 5 s.
* Instrumental parts play through as recorded.
* Pressing play, pause or seeking yourself always wins; follow picks up from the new spot.

**Do I need to re-run prep?** Only if your song folder has no `vocals.wav`. A normal prep run (with Demucs) already wrote `web/public/songs/<id>/vocals.wav`, and the page finds it there, so for "Arz Kiya Hai" just pull, run `npm install` and `npm run dev` again. If you made the song with `--no-separate` or deleted the stem, run the same prep command again without `--no-separate`; it reuses nothing then and runs Demucs. To refresh the demo song (it now has a synthetic guide vocal too): `python prep/make_demo.py`.

### How it works

1. **Guide melody.** When a song loads, `guide.js` decodes `vocals.wav` at 11 kHz and a Web Worker runs the same pitch analysis the mic uses, giving one note per 20 ms (or "nobody singing"). Reverb tails and bleed are dropped by a loudness gate relative to the song's own vocal level, then a median filter cleans spikes. About a second for a 4-minute song.
2. **Where are you?** (`dsp/follower.js`) A left-to-right probabilistic aligner, the online cousin of DTW: every mic frame it moves its belief forward by the current tempo with a little spread, then weights each spot in the song by how well its note matches yours. Notes are compared ignoring the octave, so singing an octave down works, and it learns a constant key shift if you sing in another key. Silence and consonants just coast.
3. **Music follows.** (`dsp/controller.js`) Your position is compared with the position you were *hearing* when you sang (output and input latency are taken off). A PI controller sets the tempo: the P part closes gaps, the I part learns your overall pace. It also decides when to wait and where to come back in.
4. **Tempo without chipmunks.** (`player.worklet.js`, `dsp/wsola.js`) The instrumental plays inside an AudioWorklet through WSOLA time-stretching: 46 ms grains, each placed where it best lines up with the last, so the tempo changes and the key doesn't. At 1× it is bit-exact. Tempo changes glide, and every start, stop and jump fades over 30 ms.

`npm test` runs the DSP tests, including closed-loop simulations of a slow, a fast, a wandering and a stopping singer.

## Your voice (mic)

Press **M** or the mic button. Wear headphones, so the mic hears only you.

* `getUserMedia` with echo cancelling, noise suppression and auto gain **off**: they bend pitch and loudness.
* An AudioWorklet (`mic.worklet.js`) downsamples to ~11 kHz and every 20 ms runs **YIN** pitch detection plus a loudness gate with an adaptive noise floor. It posts one small message per frame (`time, pitch, level, voiced, singing`). The same code (`audio/dsp/pitch.js`) will analyse the song's vocal stem, so the two are directly comparable.
* Frames land in a ring buffer. The rAF loop draws the pitch trace from it; React only re-renders when singing starts or stops.
* The mic only listens: it is never connected to the speakers.
* Nothing is recorded or uploaded.

## `song.json`

```jsonc
{
  "version": 1,
  "title": "…", "artist": "…",
  "audio": "instrumental.wav",
  "vocals": "vocals.wav",               // guide melody for follow mode (optional)
  "duration": 241.3,
  "script": "latin",                     // latin | devanagari | arabic
  "alignment": { "method": "whisperx", "language": "en", "alignedLines": 38 },
  "lines": [
    {
      "start": 12.31, "end": 16.02, "text": "…",
      "source": "aligned",               // aligned | enhanced | estimated
      "words": [{ "text": "…", "start": 12.31, "end": 12.7 }]
    }
  ]
}
```

---

## Project layout

```
prep/
  prep.py          Demucs -> alignment -> song.json
  lrc.py           .lrc parser + timing helpers (no dependencies)
  make_demo.py     rebuilds the bundled demo song
  test_prep.py     python -m unittest discover -s prep
web/
  src/audio/engine.js      Web Audio playback + clock (tempo-stretching worklet)
  src/audio/mic.*          mic -> pitch frames (AudioWorklet)
  src/audio/guide.*        vocal stem -> guide melody (Web Worker)
  src/audio/follow.js      mic + follower + controller -> engine
  src/audio/dsp/           pitch (YIN), follower, controller, WSOLA, simulations
  src/lib/timeline.js      pure timing helpers (npm test)
  src/components/          Lyrics, Transport, Visualizer
  public/songs/<id>/       generated songs (git-ignored, except demo)
examples/template.lrc
```

## Troubleshooting

* **Lyrics are early or late for the whole song:** re-run the same command with `--offset` (e.g. `--offset -0.3`). Re-runs reuse the stems from the last run, so only alignment runs again. Pass `--resplit` to force Demucs.
* **"WhisperX not installed: falling back…":** this is expected if you skipped it. `pip install whisperx` enables word alignment.
* **Some lines are line-synced only:** the log names each line that fell back. The usual causes are a stamp far from where the line is actually sung, or text that doesn't match what's sung.
* **The music keeps pausing on me:** the mic isn't hearing you clearly. Check the badge says *Singing* when you sing; move closer, or raise the mic level in your OS settings. Press **F** to turn follow off and sing along freely.
* **"No vocal stem for this song":** there's no `vocals.wav` next to `song.json`. Re-run prep without `--no-separate`.
* **The mic button does nothing / permission error:** browsers only allow the mic on `http://localhost` or `https`. Open the page via `localhost`, not your machine's LAN address.
* **Without headphones** the mic hears the music too, and follow mode can get confused. Headphones (wired is best: Bluetooth adds latency) make a big difference.
* **The page says it can't load the song:** check that `web/public/songs/<id>/song.json` exists and that the dev server was started from `web/`.

## License

MIT for the code. Bring your own music and lyrics. Only use songs you own or that are free to use.
