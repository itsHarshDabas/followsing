"""Tiny, dependency-free .lrc parser and timing helpers.

Supports:
  * plain LRC            [mm:ss.xx]line text
  * several stamps/line  [00:12.00][01:40.50]chorus line
  * enhanced (A2) LRC    [00:12.00]<00:12.00>word <00:12.40>word2 <00:12.90>
  * metadata tags        [ti:..] [ar:..] [al:..] [offset:+/-ms]
  * empty stamped lines  [01:02.00]           -> marks the end of the previous line
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

_TIME = r"(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?"
_LINE_STAMP = re.compile(r"\[" + _TIME + r"\]")
_WORD_STAMP = re.compile(r"<" + _TIME + r">")
_META = re.compile(r"^\[([a-zA-Z#]+):(.*)\]\s*$")

# Longest a line is allowed to stay "active" when the .lrc gives no end time
# (e.g. a lyric followed by a long instrumental before the next stamp).
MAX_LINE_SECONDS = 10.0
MIN_LINE_SECONDS = 5.0
SECONDS_PER_CHAR = 0.3  # generous sung pace, only used to cap lines before long gaps


def _to_seconds(m: re.Match) -> float:
    mins, secs, frac = m.group(1), m.group(2), m.group(3)
    t = int(mins) * 60 + int(secs)
    if frac:
        t += int(frac) / (10 ** len(frac))
    return t


@dataclass
class Word:
    text: str
    start: float | None = None
    end: float | None = None


@dataclass
class Line:
    start: float
    text: str
    end: float | None = None
    words: list[Word] = field(default_factory=list)
    source: str = "lrc"  # lrc | enhanced | aligned | estimated


@dataclass
class Lrc:
    lines: list[Line]
    meta: dict[str, str]
    breaks: list[float]  # stamps of empty lines (instrumental gaps)


def read_text(path: str | Path) -> str:
    raw = Path(path).read_bytes()
    for enc in ("utf-8-sig", "utf-16", "cp1252"):
        try:
            text = raw.decode(enc)
            if enc == "utf-16" and "\x00" in text:
                continue
            return text
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def tokenize(text: str) -> list[str]:
    return [w for w in text.split() if w]


def parse_lrc(source: str) -> Lrc:
    meta: dict[str, str] = {}
    entries: list[tuple[float, str]] = []

    for raw in source.lstrip("\ufeff").splitlines():
        raw = unicodedata.normalize("NFC", raw.strip())
        if not raw:
            continue
        stamps = list(_LINE_STAMP.finditer(raw))
        if not stamps or stamps[0].start() != 0:
            m = _META.match(raw)
            if m:
                meta[m.group(1).lower()] = m.group(2).strip()
            continue
        # consume leading consecutive stamps
        pos, times = 0, []
        for s in stamps:
            if s.start() != pos:
                break
            times.append(_to_seconds(s))
            pos = s.end()
        body = raw[pos:].strip()
        for t in times:
            entries.append((t, body))

    offset = 0.0
    if "offset" in meta:
        try:
            # LRC spec: positive offset = lyrics appear sooner
            offset = int(meta["offset"]) / 1000.0
        except ValueError:
            pass

    entries.sort(key=lambda e: e[0])
    lines: list[Line] = []
    breaks: list[float] = []
    for t, body in entries:
        t = max(0.0, t - offset)
        plain = _WORD_STAMP.sub("", body).strip()
        if not plain:
            breaks.append(t)
            lines.append(Line(start=t, text=""))  # sentinel, removed below
            continue
        line = Line(start=t, text=" ".join(tokenize(plain)))
        if _WORD_STAMP.search(body):
            line.words = _parse_enhanced(body, offset)
            if line.words:
                line.source = "enhanced"
        if not line.words:
            line.words = [Word(w) for w in tokenize(plain)]
        lines.append(line)

    # line end = next stamp (lyric or break), capped so lines don't linger
    for i, line in enumerate(lines):
        nxt = lines[i + 1].start if i + 1 < len(lines) else None
        cap = line.start + min(MAX_LINE_SECONDS, max(MIN_LINE_SECONDS, SECONDS_PER_CHAR * len(line.text)))
        line.end = min(nxt, cap) if nxt is not None else cap
        if line.end <= line.start:
            line.end = line.start + 0.5

    lines = [ln for ln in lines if ln.text]
    return Lrc(lines=lines, meta=meta, breaks=breaks)


def _parse_enhanced(body: str, offset: float) -> list[Word]:
    """Return words with start times from <mm:ss.xx> tags; a trailing tag is the end."""
    parts = _WORD_STAMP.split(body)
    # split() with 3 groups -> [pre, m, s, f, text, m, s, f, text, ...]
    words: list[Word] = []
    stamps: list[float] = []
    it = iter(parts[1:])
    for mins, secs, frac in zip(it, it, it):
        text = next(it, "")
        t = int(mins) * 60 + int(secs) + (int(frac) / 10 ** len(frac) if frac else 0)
        t = max(0.0, t - offset)
        stamps.append(t)
        for tok in tokenize(text):
            words.append(Word(tok, start=t))
    if not words:
        return []
    # fill ends from the next word's start (or the closing stamp)
    for i, w in enumerate(words):
        if i + 1 < len(words):
            w.end = words[i + 1].start
        elif stamps and stamps[-1] > (w.start or 0):
            w.end = stamps[-1]
    # several tokens sharing one stamp: spread them out
    _spread_duplicates(words)
    return words


def _spread_duplicates(words: list[Word]) -> None:
    i = 0
    while i < len(words):
        j = i
        while j + 1 < len(words) and words[j + 1].start == words[i].start:
            j += 1
        if j > i:
            s = words[i].start
            e = words[j].end if words[j].end is not None else s + 0.4 * (j - i + 1)
            estimate_words(words[i : j + 1], s, e)
        i = j + 1


def _weight(token: str) -> float:
    letters = sum(1 for ch in token if unicodedata.category(ch)[0] in "LM")
    return max(1.0, letters) + 0.5


def estimate_words(words: list[Word], start: float, end: float) -> None:
    """Spread words over [start, end] in proportion to their length."""
    if not words:
        return
    span = max(0.05, end - start)
    total = sum(_weight(w.text) for w in words)
    t = start
    for w in words:
        d = span * _weight(w.text) / total
        w.start, w.end = round(t, 3), round(t + d, 3)
        t += d


def fill_missing(words: list[Word], line_start: float, line_end: float) -> None:
    """Give timings to words that have none, interpolating between known neighbours."""
    n = len(words)
    i = 0
    while i < n:
        if words[i].start is not None and words[i].end is not None:
            i += 1
            continue
        j = i
        while j < n and (words[j].start is None or words[j].end is None):
            j += 1
        left = words[i - 1].end if i > 0 else line_start
        right = words[j].start if j < n else line_end
        if right is None or left is None or right <= left:
            right = (left or line_start) + 0.3 * (j - i)
        estimate_words(words[i:j], left, right)
        i = j


def detect_script(text: str) -> str:
    """'devanagari', 'arabic' or 'latin' depending on which letters dominate."""
    counts = {"devanagari": 0, "arabic": 0, "latin": 0}
    for ch in text:
        o = ord(ch)
        if 0x0900 <= o <= 0x097F or 0xA8E0 <= o <= 0xA8FF:
            counts["devanagari"] += 1
        elif 0x0600 <= o <= 0x06FF or 0x0750 <= o <= 0x077F or 0xFB50 <= o <= 0xFEFF:
            counts["arabic"] += 1
        elif ch.isalpha() and o < 0x0250:
            counts["latin"] += 1
    return max(counts, key=counts.get)
