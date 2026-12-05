// Pure timing helpers (no DOM) so they can be unit-tested with `node --test`.

/** Index of the last line whose start <= t, or -1. Binary search. */
export function lineAt(lines, t) {
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].start <= t) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return ans
}

/** 0..1 progress of a word at time t. */
export function wordProgress(word, t) {
  if (t <= word.start) return 0
  if (t >= word.end) return 1
  const d = word.end - word.start
  return d > 0 ? (t - word.start) / d : 1
}

/**
 * Countdown before the next line when there is a long gap (intro, solos).
 * Returns null when no countdown should show, else { index, remaining }.
 */
export function gapCountdown(lines, t, { minGap = 4, lead = 3 } = {}) {
  const i = lineAt(lines, t)
  const next = lines[i + 1]
  if (!next) return null
  const prevEnd = i >= 0 ? lines[i].end : 0
  if (t < prevEnd) return null
  if (next.start - prevEnd < minGap) return null
  const remaining = next.start - t
  if (remaining > lead || remaining <= 0) return null
  return { index: i + 1, remaining }
}

export function formatTime(s) {
  if (!Number.isFinite(s) || s < 0) s = 0
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  return `${m}:${sec.toString().padStart(2, '0')}`
}

/** Normalise song.json so the UI can trust it. */
export function normaliseSong(raw) {
  const lines = (raw.lines || [])
    .filter((l) => l && typeof l.start === 'number' && l.text)
    .map((l) => {
      const words =
        Array.isArray(l.words) && l.words.length
          ? l.words.map((w) => ({ text: w.text, start: +w.start, end: +w.end }))
          : [{ text: l.text, start: l.start, end: l.end ?? l.start + 3 }]
      return { start: l.start, end: l.end ?? words[words.length - 1].end, text: l.text, words, source: l.source }
    })
    .sort((a, b) => a.start - b.start)
  return { ...raw, lines, rtl: raw.script === 'arabic' }
}
