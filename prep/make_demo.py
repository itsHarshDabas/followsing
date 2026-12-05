#!/usr/bin/env python3
"""Build the bundled demo song from scratch (no third-party audio or lyrics).

Synthesizes a short 96 BPM instrumental with the standard library, writes an
original .lrc, then runs prep.py on it (with --no-separate, since there are no
vocals to remove). Re-run any time:  python prep/make_demo.py
"""

from __future__ import annotations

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
    with tempfile.TemporaryDirectory() as tmp:
        wav, lrc = Path(tmp) / "demo.wav", Path(tmp) / "demo.lrc"
        print("synthesizing demo instrumental…")
        write_wav(wav, render())
        write_lrc(lrc)
        prep.main(["--audio", str(wav), "--lrc", str(lrc), "--id", "demo",
                   "--title", "FollowSing Demo", "--artist", "Synth placeholder",
                   "--no-separate", "--align", "lrc"])


if __name__ == "__main__":
    main()
