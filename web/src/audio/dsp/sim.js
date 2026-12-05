// Synthetic songs and singers for testing the follower and the tempo
// controller without a microphone. Deterministic (seeded).

import { FollowController } from './controller.js'

export function rng(seed = 1) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * A song-like vocal melody: phrases of 6-12 notes on a scale, short breaths
 * between phrases, a couple of longer instrumental gaps, and some repeated
 * phrases (choruses) to make it hard.
 */
export function makeGuide({ seconds = 90, hop = 0.02, seed = 3, tonic = 57 } = {}) {
  const r = rng(seed)
  const scale = [0, 2, 3, 5, 7, 8, 10, 12]
  const n = Math.round(seconds / hop)
  const midi = new Float32Array(n).fill(NaN)
  const phrases = []
  let t = 4 // intro
  let chorus = null
  while (t < seconds - 4) {
    let notes
    if (chorus && r() < 0.35) notes = chorus
    else {
      notes = []
      let deg = Math.floor(r() * 5)
      const len = 6 + Math.floor(r() * 7)
      for (let k = 0; k < len; k++) {
        deg = Math.max(0, Math.min(scale.length - 1, deg + Math.round((r() - 0.5) * 3)))
        notes.push({ m: tonic + scale[deg], d: 0.18 + r() * 0.45 })
      }
      if (!chorus && r() < 0.5) chorus = notes
    }
    const start = t
    for (const { m, d } of notes) {
      const a = Math.round(t / hop)
      const b = Math.min(n, Math.round((t + d) / hop))
      for (let i = a; i < b; i++) midi[i] = m + 0.15 * Math.sin(i * 0.9) // a little vibrato
      t += d
      if (r() < 0.25) t += 0.06 // tiny articulation gap
    }
    phrases.push({ start, end: t })
    t += r() < 0.15 ? 5 + r() * 4 : 0.5 + r() * 1.2
  }
  return { midi, hop, phrases }
}

/**
 * What the mic would hear from a singer whose song position runs at `tempo(t)`
 * (song seconds per real second). Adds pitch noise, octave errors, dropouts,
 * a key shift and late entries.
 */
export function singerFrames(guide, { tempo = () => 1, seconds, transpose = 0, noise = 0.35, seed = 9, startAt = 0 } = {}) {
  const r = rng(seed)
  const hop = guide.hop
  const frames = []
  let pos = startAt
  const n = Math.round(seconds / hop)
  for (let i = 0; i < n; i++) {
    const t = i * hop
    pos += tempo(t) * hop
    const j = Math.round(pos / hop)
    let m = j < guide.midi.length ? guide.midi[j] : NaN
    if (m === m) {
      m += transpose + (r() - 0.5) * 2 * noise
      if (r() < 0.03) m += r() < 0.5 ? 12 : -12 // octave slips
      if (r() < 0.06) m = NaN // consonants / dropouts
    }
    frames.push({ t, pos, midi: m })
  }
  return frames
}

/**
 * Closed loop: a simulated singer (who keeps their own time and ignores the
 * music) and a simulated player that obeys the controller like the worklet
 * does (rate glides at 0.6/s, pause/resume/seek are instant).
 */
export function simulate(guide, { seconds, singerTempo = () => 1, silences = [], seed = 1, noise = 0.35, startAt = 0 }) {
  const r = rng(seed)
  const hop = guide.hop
  const ctl = new FollowController(guide)
  ctl.reset(startAt)
  let music = startAt
  let rate = 1
  let target = 1
  let playing = true
  let singer = startAt
  const log = []
  for (let t = 0; t < seconds; t += hop) {
    const inSilence = silences.find((s) => t >= s.at && t < s.at + s.for)
    if (inSilence && inSilence.restartFrom != null && !inSilence.done) {
      inSilence.done = true
      singer = inSilence.restartFrom
    }
    if (!inSilence || inSilence.keepTime) singer += singerTempo(t) * hop
    const j = Math.round(singer / hop)
    let midi = !inSilence && j < guide.midi.length ? guide.midi[j] : NaN
    if (midi === midi) {
      midi += (r() - 0.5) * 2 * noise
      if (r() < 0.05) midi = NaN
    }
    const singing = midi === midi || (!inSilence && guide.midi[j] === guide.midi[j])
    const before = music
    const cmd = ctl.onFrame({ midi, singing }, { pos: music, rate, playing })
    if (cmd?.type === 'rate') target = cmd.rate
    else if (cmd?.type === 'wait') playing = false
    else if (cmd?.type === 'resume') {
      playing = true
      music = cmd.from
    } else if (cmd?.type === 'seek') music = cmd.to
    rate += Math.max(-1.5 * hop, Math.min(1.5 * hop, target - rate))
    if (playing) music += rate * hop
    log.push({ t, music, before, singer, rate, playing, inSilence: !!inSilence, cmd })
    if (singer >= guide.midi.length * hop - 1) break
  }
  return log
}

export function syncError(log, from, to, guide) {
  const errs = log
    .filter((l) => l.t >= from && l.t < to && !l.inSilence && guide.midi[Math.round(l.singer / guide.hop)] === guide.midi[Math.round(l.singer / guide.hop)])
    .map((l) => Math.abs(l.music - l.singer))
    .sort((a, b) => a - b)
  return { median: errs[errs.length >> 1], p90: errs[Math.floor(errs.length * 0.9)] }
}


/** Real singers skip notes and breathe mid-line while keeping time. */
export function breaths(seconds, { seed = 4, every = 6, min = 0.4, max = 1.4 } = {}) {
  const r = rng(seed)
  const out = []
  for (let t = 5 + r() * every; t < seconds; t += every * (0.5 + r())) out.push({ at: t, for: min + r() * (max - min), keepTime: true })
  return out
}
