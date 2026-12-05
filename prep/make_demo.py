#!/usr/bin/env python3
"""Build the bundled demo song from scratch (no third-party audio or lyrics).

Synthesizes a short 96 BPM instrumental with the standard library, writes an
original .lrc, then runs prep.py on it (with --no-separate, since there are no
vocals to remove). It also synthesizes a simple "sung" melody as vocals.wav,
so follow mode has a guide melody to follow on the demo.
Re-run any time:  python prep/make_demo.py

`python prep/make_demo.py --singer out.wav --tempo 0.9` instead renders just
that melody at another tempo / key, handy as a fake singer for testing.
"""

from __future__ import annotations

import json
import math
import random
import struct
import sys
import tempfile
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import prep  # noqa: E402

SR = 22050
BPM = 96
BEAT = 60 / BPM
BAR = 4 * BEAT
BARS = 12
DUR = BARS * BAR + 1.5

# A minor - F - C - G, two bars each pass
CHORDS = [(57, 60, 64), (53, 57, 60), (48, 52, 55), (55, 59, 62)]


def hz(midi: int) -> float:
    return 440.0 * 2 ** ((midi - 69) / 12)


def render() -> list[float]:
    n = int(DUR * SR)
    out = [0.0] * n
    rnd = random.Random(7)

    def add(start: float, length: float, fn) -> None:
        a, b = int(start * SR), min(n, int((start + length) * SR))
        for i in range(a, b):
            out[i] += fn((i - a) / SR)

    for bar in range(BARS):
        t0 = bar * BAR
        chord = CHORDS[(bar // 2) % len(CHORDS)] if bar >= 1 else CHORDS[0]
        # soft pad: detuned sines with slow attack
        for note in chord:
            f = hz(note)
            add(t0, BAR, lambda t, f=f: 0.045 * min(1, t / 0.4) * min(1, (BAR - t) / 0.3)
                * (math.sin(2 * math.pi * f * t) + 0.5 * math.sin(2 * math.pi * f * 1.003 * t)
                   + 0.2 * math.sin(4 * math.pi * f * t)))
        if bar == 0:
            continue
        root = hz(chord[0] - 24)
        for beat in range(4):
            tb = t0 + beat * BEAT
            # kick
            add(tb, 0.25, lambda t: 0.55 * math.exp(-t * 18) * math.sin(2 * math.pi * (50 + 90 * math.exp(-t * 40)) * t))
            # bass pluck
            add(tb, BEAT * 0.9, lambda t, f=root: 0.16 * math.exp(-t * 4) * math.sin(2 * math.pi * f * t))
            # off-beat hat
            add(tb + BEAT / 2, 0.06, lambda t: 0.05 * math.exp(-t * 70) * (rnd.random() * 2 - 1))
        # arpeggio twinkle on the last two beats
        for k, note in enumerate(chord):
            add(t0 + 2 * BEAT + k * BEAT / 2, 0.5,
                lambda t, f=hz(note + 12): 0.05 * math.exp(-t * 6) * math.sin(2 * math.pi * f * t))

    peak = max(abs(x) for x in out) or 1.0
    return [x / peak * 0.85 for x in out]


# The demo tune: per lyric line, (scale degree in A minor, beats). Original.
PHRASES = [
    [(0, 1), (2, 0.5), (4, 0.5), (4, 1), (3, 0.5), (2, 0.5), (1, 1.5)],
    [(4, 0.5), (4, 0.5), (5, 1), (4, 0.5), (2, 0.5), (3, 1), (2, 0.5), (0, 1.5)],
    [(2, 1), (4, 1), (7, 1.5), (6, 0.5), (4, 2)],
    [(5, 0.5), (4, 0.5), (2, 1), (3, 1), (1, 0.5), (0, 0.5), (1, 2)],
    [(4, 0.5), (5, 0.5), (7, 1), (6, 1), (4, 0.5), (2, 0.5), (0, 2)],
]
A_MINOR = [57, 59, 60, 62, 64, 65, 67, 69]


def melody_notes(tempo: float = 1.0, transpose: int = 0) -> list[tuple[float, float, int]]:
    """(start, length, midi) for the demo tune; tempo < 1 sings slower."""
    notes = []
    for i, phrase in enumerate(PHRASES):
        t = (BAR * (1 + 2 * i) + 0.15) / tempo
        for deg, beats in phrase:
            d = beats * BEAT / tempo
            notes.append((t, d * 0.94, A_MINOR[deg] + transpose))
            t += d
    return notes


def render_voice(tempo: float = 1.0, transpose: int = 0, dur: float | None = None) -> list[float]:
    """A plain synthetic 'ah': harmonics with vibrato and soft attack."""
    dur = dur or DUR / tempo
    n = int(dur * SR)
    out = [0.0] * n
    for start, length, m in melody_notes(tempo, transpose):
        f = hz(m)
        a, b = int(start * SR), min(n, int((start + length) * SR))
        phase = 0.0
        for i in range(a, b):
            t = (i - a) / SR
            vib = 1 + 0.008 * math.sin(2 * math.pi * 5.2 * t) * min(1, t / 0.25)
            phase += 2 * math.pi * f * vib / SR
            env = min(1, t / 0.04) * min(1, (length - t) / 0.06)
            out[i] += 0.3 * env * (math.sin(phase) + 0.6 * math.sin(2 * phase)
                                   + 0.35 * math.sin(3 * phase) + 0.15 * math.sin(4 * phase))
    peak = max(abs(x) for x in out) or 1.0
    return [x / peak * 0.8 for x in out]


def write_wav(path: Path, samples: list[float]) -> None:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, s)) * 32767)) for s in samples))


def stamp(t: float) -> str:
    m, s = divmod(t, 60)
    return f"{int(m):02d}:{s:05.2f}"


def write_lrc(path: Path) -> None:
    # Original placeholder lyrics written for this demo.
    lines = [
        "Hum the first note, let the room fall still",
        "Every step I take, the music follows",
        "धुन तेरी, आवाज़ मेरी",
        "Slow it down and it waits for me",
        "Sing it out, the night is listening",
    ]
    body = ["[ti:FollowSing Demo]", "[ar:FollowSing]", ""]
    for i, text in enumerate(lines):
        t = BAR * (1 + 2 * i) + 0.15
        if i == 1:
            # one enhanced (word-stamped) line to show both paths
            words = text.split()
            step = (BAR * 1.6) / len(words)
            tagged = " ".join(f"<{stamp(t + k * step)}>{w}" for k, w in enumerate(words))
            body.append(f"[{stamp(t)}]{tagged} <{stamp(t + len(words) * step)}>")
        else:
            body.append(f"[{stamp(t)}]{text}")
    body.append(f"[{stamp(BAR * 11 + 0.2)}]")
    path.write_text("\n".join(body) + "\n", "utf-8")


def main() -> None:
    import argparse
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--singer", type=Path, help="only render the tune to this wav (a fake singer)")
    ap.add_argument("--tempo", type=float, default=1.0)
    ap.add_argument("--transpose", type=int, default=0)
    a = ap.parse_args()
    if a.singer:
        write_wav(a.singer, render_voice(a.tempo, a.transpose))
        print(f"wrote {a.singer}")
        return
    with tempfile.TemporaryDirectory() as tmp:
        wav, lrc = Path(tmp) / "demo.wav", Path(tmp) / "demo.lrc"
        print("synthesizing demo instrumental…")
        write_wav(wav, render())
        write_lrc(lrc)
        prep.main(["--audio", str(wav), "--lrc", str(lrc), "--id", "demo",
                   "--title", "FollowSing Demo", "--artist", "Synth placeholder",
                   "--no-separate", "--align", "lrc"])
    out_dir = prep.DEFAULT_SONGS_DIR / "demo"
    print("synthesizing demo guide vocal…")
    write_wav(out_dir / "vocals.wav", render_voice())
    doc_path = out_dir / "song.json"
    doc = json.loads(doc_path.read_text("utf-8"))
    doc["vocals"] = "vocals.wav"
    doc_path.write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n", "utf-8")


if __name__ == "__main__":
    main()
