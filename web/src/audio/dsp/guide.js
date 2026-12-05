import { hzToMidi } from './pitch.js'

/**
 * Turn analysed frames of the vocal stem into a clean melody line.
 *
 * Separated vocal stems carry reverb tails and bleed from other instruments,
 * so a frame only counts as sung if it is loud relative to the song's own
 * vocal level and clearly pitched. Then a 5-frame median removes pitch spikes
 * and voiced blips shorter than 60 ms are dropped.
 *
 * `lead` is the analysis look-behind (seconds): frame k describes audio
 * ending at lead + k*hop, so we pad the front to make index * hop = seconds.
 */
export function buildGuide(frames, { hop, lead = 0 }) {
  const dbs = frames.map((f) => f.db).filter((d) => d > -100).sort((a, b) => a - b)
  const loud = dbs.length ? dbs[Math.floor(dbs.length * 0.9)] : -20
  const thr = Math.max(-55, loud - 26)
  const pad = Math.max(0, Math.round((lead - 0.02) / hop))
  const n = frames.length + pad
  const raw = new Float32Array(n).fill(NaN)
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]
    if (f.hz > 0 && f.aperiodicity < 0.3 && f.db > thr) raw[i + pad] = hzToMidi(f.hz)
  }
  const midi = new Float32Array(n).fill(NaN)
  const win = []
  for (let i = 0; i < n; i++) {
    if (raw[i] !== raw[i]) continue
    win.length = 0
    for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < n && raw[k] === raw[k]) win.push(raw[k])
    win.sort((a, b) => a - b)
    midi[i] = win[win.length >> 1]
  }
  // drop tiny voiced islands
  for (let i = 0; i < n; ) {
    if (midi[i] !== midi[i]) {
      i++
      continue
    }
    let j = i
    while (j < n && midi[j] === midi[j]) j++
    if (j - i < 3) midi.fill(NaN, i, j)
    i = j
  }
  let voiced = 0
  let sum = 0
  for (let i = 0; i < n; i++)
    if (midi[i] === midi[i]) {
      voiced++
      sum += midi[i]
    }
  return { midi, hop, voicedRatio: voiced / Math.max(1, n), meanMidi: voiced ? sum / voiced : NaN }
}
