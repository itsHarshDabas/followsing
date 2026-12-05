#!/usr/bin/env python3
"""FollowSing prep: turn a song you own + your own .lrc into karaoke assets.

    song.mp3 + song.lrc
        -> Demucs (--two-stems=vocals)  -> vocals.wav, instrumental.wav
        -> align .lrc lines to the vocal stem (WhisperX / wav2vec2)
        -> song.json  (line + word timings)

Everything runs locally. Example:

    python prep/prep.py --audio "~/Music/Arz Kiya Hai.mp3" --lrc arz.lrc \\
        --id arz-kiya-hai --title "Arz Kiya Hai" --artist "Artist"

The output folder (web/public/songs/<id>/) is picked up by the web page.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lrc import (  # noqa: E402
    Line,
    Word,
    detect_script,
    estimate_words,
    fill_missing,
    parse_lrc,
    read_text,
)

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SONGS_DIR = ROOT / "web" / "public" / "songs"
SCHEMA_VERSION = 1


def log(msg: str) -> None:
    print(f"\033[38;5;213m[followsing]\033[0m {msg}", flush=True)


def die(msg: str) -> None:
    print(f"\033[31m[followsing] error:\033[0m {msg}", file=sys.stderr)
    sys.exit(1)


# --------------------------------------------------------------------------- audio


def require_ffmpeg() -> None:
    if not shutil.which("ffmpeg"):
        die("ffmpeg not found on PATH. Install it first (see README).")


def to_wav(src: Path, dst: Path, sr: int | None = None, mono: bool = False) -> None:
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src)]
    if mono:
        cmd += ["-ac", "1"]
    if sr:
        cmd += ["-ar", str(sr)]
    cmd += ["-c:a", "pcm_s16le", str(dst)]
    subprocess.run(cmd, check=True)


def encode_for_web(src_wav: Path, out_dir: Path, fmt: str) -> str:
    """Write the instrumental the browser will load. Lossless by default:
    MP3/AAC add encoder padding that shifts the clock by a few dozen ms."""
    if fmt == "wav":
        dst = out_dir / "instrumental.wav"
        if src_wav.resolve() != dst.resolve():
            shutil.copyfile(src_wav, dst)
    elif fmt == "flac":
        dst = out_dir / "instrumental.flac"
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src_wav), "-c:a", "flac", str(dst)],
            check=True,
        )
    else:
        die(f"unknown --web-format {fmt}")
    return dst.name


def wav_duration(path: Path) -> float:
    with wave.open(str(path), "rb") as w:
        return w.getnframes() / float(w.getframerate())


def separate(audio: Path, out_dir: Path, model: str, device: str) -> tuple[Path, Path]:
    """Run Demucs two-stem separation. Returns (vocals.wav, instrumental.wav)."""
    try:
        import demucs  # noqa: F401
    except ImportError:
        die("Demucs is not installed. `pip install -r prep/requirements.txt`, "
            "or pass --stems-dir / --no-separate.")
    with tempfile.TemporaryDirectory(prefix="followsing-") as tmp:
        tmp = Path(tmp)
        # Demucs names the output after the input file; give it a safe name.
        src = tmp / "track.wav"
        to_wav(audio, src)
        cmd = [sys.executable, "-m", "demucs", "--two-stems=vocals", "-n", model,
               "-o", str(tmp / "out"), str(src)]
        if device != "auto":
            cmd += ["-d", device]
        log(f"separating stems with Demucs ({model}) — this can take a few minutes on CPU…")
        t0 = time.time()
        if subprocess.run(cmd).returncode != 0:
            die("Demucs failed (see its output above). If it could not download the model, "
                "check your connection, or try --demucs-model hf://htdemucs to fetch it from Hugging Face.")
        # Demucs writes <out>/<model name>/track/{vocals,no_vocals}.wav
        found = sorted((tmp / "out").rglob("no_vocals.wav"))
        if not found or not (found[0].parent / "vocals.wav").exists():
            die(f"Demucs finished but stems were not found in {tmp / 'out'}")
        vocals, inst = found[0].parent / "vocals.wav", found[0]
        out_v, out_i = out_dir / "vocals.wav", out_dir / "_instrumental_src.wav"
        shutil.move(str(vocals), out_v)
        shutil.move(str(inst), out_i)
        log(f"stems ready in {time.time() - t0:.0f}s")
        return out_v, out_i


# --------------------------------------------------------------------------- alignment


def pick_align_language(lines: list[Line], requested: str) -> tuple[str, str]:
    """Choose the wav2vec2 alignment language from the lyric script.

    The acoustic model must share the lyric's alphabet: the Hindi model knows
    Devanagari letters, the Urdu model Perso-Arabic ones. Romanized Hindi/Urdu
    ("arz kiya hai") is written in Latin letters, so the English model — which
    maps Latin letters to sounds — aligns it far better than the Hindi one.
    """
    script = detect_script(" ".join(l.text for l in lines))
    if requested != "auto":
        return requested, script
    return {"devanagari": "hi", "arabic": "ur", "latin": "en"}[script], script


def align_whisperx(lines: list[Line], vocals: Path, language: str, device: str,
                   model_name: str | None) -> int:
    """Forced-align each .lrc line against the vocal stem. Returns lines aligned."""
    import whisperx  # heavy import, only when needed
    import torch

    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else "cpu"
    log(f"loading alignment model (language={language}, device={device})…")
    model, meta = whisperx.load_align_model(language_code=language, device=device,
                                            model_name=model_name)
    audio = whisperx.load_audio(str(vocals))
    total = len(audio) / 16000.0

    aligned = 0
    for i, line in enumerate(lines):
        nxt = lines[i + 1].start if i + 1 < len(lines) else total
        # Window: a little before the stamp (people sing early), up to the next line.
        t1 = max(0.0, line.start - 0.35)
        t2 = min(total, max(line.end or nxt, nxt) + 0.15)
        tokens = [w.text for w in line.words]
        try:
            res = whisperx.align([{"start": t1, "end": t2, "text": " ".join(tokens)}],
                                 model, meta, audio, device, return_char_alignments=False)
        except Exception as e:  # keep going; this line falls back to .lrc timing
            log(f"  line {i + 1}: alignment error ({e}); using .lrc timing")
            continue
        got = [w for seg in res.get("segments", []) for w in seg.get("words", [])]
        if len(got) != len(tokens):
            log(f"  line {i + 1}: word count mismatch ({len(got)} vs {len(tokens)}); using .lrc timing")
            continue
        timed = [(g.get("start"), g.get("end")) for g in got]
        n_ok = sum(1 for s, e in timed if s is not None and e is not None)
        if n_ok < max(1, len(tokens) // 2):
            log(f"  line {i + 1}: too few words aligned ({n_ok}/{len(tokens)}); using .lrc timing")
            continue
        for w, (s, e) in zip(line.words, timed):
            # clamp to the window so a bad frame can't throw a word far away
            w.start = None if s is None else round(min(max(s, t1), t2), 3)
            w.end = None if e is None else round(min(max(e, t1), t2), 3)
        line.source = "aligned"
        aligned += 1
        if (i + 1) % 10 == 0:
            log(f"  aligned {i + 1}/{len(lines)} lines")
    return aligned


def finalize(lines: list[Line], duration: float) -> None:
    """Make every word timed, monotonic, and line bounds match their words."""
    for i, line in enumerate(lines):
        if line.source in ("lrc",):
            estimate_words(line.words, line.start, line.end)
            line.source = "estimated"
        else:
            fill_missing(line.words, line.start, line.end)
        prev = None
        for w in line.words:
            if prev is not None and w.start < prev:
                w.start = prev
            if w.end < w.start:
                w.end = w.start
            prev = w.end
        if line.source == "aligned":
            line.start = min(line.start, line.words[0].start)
            line.end = line.words[-1].end
        else:
            line.end = max(line.end, line.words[-1].end)
        line.end = min(line.end, duration)


def to_json(lines: list[Line], meta: dict) -> dict:
    return {
        **meta,
        "lines": [
            {
                "start": round(l.start, 3),
                "end": round(l.end, 3),
                "text": l.text,
                "source": l.source,
                "words": [{"text": w.text, "start": w.start, "end": w.end} for w in l.words],
            }
            for l in lines
        ],
    }


def update_index(songs_dir: Path) -> None:
    """Rebuild songs/index.json from every folder that holds a song.json."""
    songs = []
    for sj in sorted(songs_dir.glob("*/song.json")):
        try:
            d = json.loads(sj.read_text("utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        songs.append({"id": sj.parent.name, "title": d.get("title", sj.parent.name), "artist": d.get("artist", "")})
    # your songs first, the demo last
    songs.sort(key=lambda s: (s["id"] == "demo", s["title"].lower()))
    (songs_dir / "index.json").write_text(json.dumps({"songs": songs}, ensure_ascii=False, indent=2) + "\n", "utf-8")


# --------------------------------------------------------------------------- main


def slugify(s: str) -> str:
    out = "".join(ch.lower() if ch.isalnum() else "-" for ch in s)
    return "-".join(p for p in out.split("-") if p) or "song"


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--audio", required=True, type=Path, help="the full mix (mp3/wav/flac/m4a…)")
    ap.add_argument("--lrc", required=True, type=Path, help="your synced lyrics file")
    ap.add_argument("--id", help="folder name / URL id (default: from title or file name)")
    ap.add_argument("--title")
    ap.add_argument("--artist")
    ap.add_argument("--songs-dir", type=Path, default=DEFAULT_SONGS_DIR)
    ap.add_argument("--align", choices=["auto", "whisperx", "lrc"], default="auto",
                    help="auto: WhisperX if installed, else .lrc timing (default)")
    ap.add_argument("--language", default="auto",
                    help="alignment model language: auto | hi | ur | en | … "
                         "(auto picks from the lyric script; romanized -> en)")
    ap.add_argument("--align-model", help="override the Hugging Face wav2vec2 model id")
    ap.add_argument("--device", default="auto", help="auto | cpu | cuda | mps")
    ap.add_argument("--demucs-model", default="htdemucs")
    ap.add_argument("--stems-dir", type=Path,
                    help="skip Demucs; folder already holding vocals.wav + no_vocals.wav")
    ap.add_argument("--resplit", action="store_true",
                    help="run Demucs again even if stems from a previous run exist")
    ap.add_argument("--no-separate", action="store_true",
                    help="skip Demucs and use --audio as the instrumental (testing / demos)")
    ap.add_argument("--web-format", choices=["wav", "flac"], default="wav")
    ap.add_argument("--offset", type=float, default=0.0,
                    help="seconds added to every timestamp (fix a constant lyric lag)")
    a = ap.parse_args(argv)

    audio = a.audio.expanduser()
    if not audio.exists():
        die(f"audio not found: {audio}")
    if not a.lrc.expanduser().exists():
        die(f"lrc not found: {a.lrc}")
    require_ffmpeg()

    lrc = parse_lrc(read_text(a.lrc.expanduser()))
    if not lrc.lines:
        die("no timed lyric lines found in the .lrc")
    title = a.title or lrc.meta.get("ti") or audio.stem
    artist = a.artist or lrc.meta.get("ar") or ""
    song_id = slugify(a.id or title)
    out_dir = a.songs_dir.expanduser() / song_id
    out_dir.mkdir(parents=True, exist_ok=True)
    log(f"{title!r} -> {out_dir}")
    log(f"parsed {len(lrc.lines)} lyric lines"
        + (f" ({sum(l.source == 'enhanced' for l in lrc.lines)} with word stamps)" if any(l.source == "enhanced" for l in lrc.lines) else ""))

    if a.offset:
        for l in lrc.lines:
            l.start += a.offset
            l.end += a.offset
            for w in l.words:
                if w.start is not None:
                    w.start += a.offset
                    w.end = None if w.end is None else w.end + a.offset

    # 1. stems
    if a.no_separate:
        vocals, inst_src = None, out_dir / "_instrumental_src.wav"
        to_wav(audio, inst_src)
    elif a.stems_dir:
        sd = a.stems_dir.expanduser()
        vocals, inst_src = sd / "vocals.wav", sd / "no_vocals.wav"
        if not vocals.exists() or not inst_src.exists():
            die(f"{sd} must contain vocals.wav and no_vocals.wav")
        shutil.copyfile(vocals, out_dir / "vocals.wav")
        vocals = out_dir / "vocals.wav"
    else:
        stamp = {"source": audio.name, "size": audio.stat().st_size, "model": a.demucs_model}
        stamp_path = out_dir / ".stems.json"
        cached_inst = next((out_dir / n for n in ("instrumental.wav", "instrumental.flac")
                            if (out_dir / n).exists()), None)
        cached = (not a.resplit and cached_inst and (out_dir / "vocals.wav").exists()
                  and stamp_path.exists() and json.loads(stamp_path.read_text()) == stamp)
        if cached:
            log("reusing stems from the last run (pass --resplit to run Demucs again)")
            vocals, inst_src = out_dir / "vocals.wav", cached_inst
        else:
            vocals, inst_src = separate(audio, out_dir, a.demucs_model, a.device)
            stamp_path.write_text(json.dumps(stamp))

    tmp_wav = out_dir / "_inst_pcm.wav"
    to_wav(inst_src, tmp_wav)  # normalise to 16-bit PCM wav
    duration = wav_duration(tmp_wav)
    audio_name = encode_for_web(tmp_wav, out_dir, a.web_format)
    for p in (tmp_wav, out_dir / "_instrumental_src.wav"):
        if p.exists() and p.name != audio_name:
            p.unlink()
    log(f"instrumental: {audio_name} ({duration:.1f}s)")

    # 2. alignment
    language, script = pick_align_language(lrc.lines, a.language)
    mode = a.align
    if mode in ("auto", "whisperx"):
        has_lrc_words = all(l.source == "enhanced" for l in lrc.lines)
        if vocals is None:
            log("no vocal stem (--no-separate): using .lrc timing")
            mode = "lrc"
        elif has_lrc_words and mode == "auto":
            log("every line already has word stamps (enhanced .lrc): skipping alignment")
            mode = "lrc"
        else:
            try:
                import whisperx  # noqa: F401
                mode = "whisperx"
            except ImportError:
                if a.align == "whisperx":
                    die("WhisperX is not installed (`pip install whisperx`).")
                log("WhisperX not installed: falling back to line-level .lrc timing")
                mode = "lrc"

    n_aligned = 0
    if mode == "whisperx":
        log(f"lyrics look {script}; aligning with the '{language}' model")
        mono16 = out_dir / "_vocals16k.wav"
        to_wav(vocals, mono16, sr=16000, mono=True)
        try:
            n_aligned = align_whisperx(lrc.lines, mono16, language, a.device, a.align_model)
        except Exception as e:
            log(f"alignment failed ({e}); falling back to .lrc timing")
        finally:
            mono16.unlink(missing_ok=True)
        log(f"word-aligned {n_aligned}/{len(lrc.lines)} lines; the rest use .lrc timing")

    finalize(lrc.lines, duration)

    doc = to_json(lrc.lines, {
        "version": SCHEMA_VERSION,
        "id": song_id,
        "title": title,
        "artist": artist,
        "audio": audio_name,
        # the vocal stem is the guide melody that follow mode tracks you against
        **({"vocals": "vocals.wav"} if (out_dir / "vocals.wav").exists() else {}),
        "duration": round(duration, 3),
        "script": script,
        "alignment": {
            "method": "whisperx" if n_aligned else ("lrc-words" if any(l.source == "enhanced" for l in lrc.lines) else "lrc-lines"),
            "language": language if n_aligned else None,
            "alignedLines": n_aligned,
        },
    })
    (out_dir / "song.json").write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n", "utf-8")
    update_index(a.songs_dir.expanduser())
    log(f"done → {out_dir / 'song.json'}")
    log("start the page with:  cd web && npm run dev")


if __name__ == "__main__":
    main()
