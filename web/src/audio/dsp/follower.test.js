import test from 'node:test'
import assert from 'node:assert/strict'
import { Follower, foldedDistance, phraseStart, voicedFraction } from './follower.js'
import { makeGuide, singerFrames } from './sim.js'

function track(guide, frames, rate = 1) {
  const f = new Follower(guide)
  f.reset(frames[0].pos, 0.5)
  const errs = []
  for (const fr of frames) {
    f.step(fr.midi, rate)
    // only judge while singing (in gaps there's nothing to hear)
    const j = Math.round(fr.pos / guide.hop)
    if (guide.midi[j] === guide.midi[j]) errs.push(Math.abs(f.pos - fr.pos))
  }
  errs.sort((a, b) => a - b)
  return { median: errs[errs.length >> 1], p90: errs[Math.floor(errs.length * 0.9)], f }
}

test('folded distance ignores octaves', () => {
  assert.equal(foldedDistance(60, 48), 0)
  assert.equal(foldedDistance(61, 48), 1)
  assert.equal(foldedDistance(59, 72), 1)
  assert.equal(foldedDistance(66, 60), 6)
})

test('follows a singer at the original tempo', () => {
  const g = makeGuide()
  const { median, p90 } = track(g, singerFrames(g, { seconds: 80 }))
  assert.ok(median < 0.1, `median ${median}`)
  assert.ok(p90 < 0.3, `p90 ${p90}`)
})

test('follows a singer who drags (15% slow) and one who rushes (15% fast)', () => {
  const g = makeGuide({ seed: 5 })
  for (const tempo of [0.85, 1.15]) {
    const { median, p90 } = track(g, singerFrames(g, { seconds: 70, tempo: () => tempo }))
    assert.ok(median < 0.15, `tempo ${tempo}: median ${median}`)
    assert.ok(p90 < 0.45, `tempo ${tempo}: p90 ${p90}`)
  }
})

test('follows a singer whose tempo wanders', () => {
  const g = makeGuide({ seed: 11 })
  const tempo = (t) => 1 + 0.18 * Math.sin(t / 6)
  const { median, p90 } = track(g, singerFrames(g, { seconds: 80, tempo }))
  assert.ok(median < 0.15, `median ${median}`)
  assert.ok(p90 < 0.45, `p90 ${p90}`)
})

test('learns that you sing an octave down, or in another key', () => {
  const g = makeGuide({ seed: 2 })
  const a = track(g, singerFrames(g, { seconds: 60, transpose: -12 }))
  assert.ok(a.median < 0.12, `octave: median ${a.median}`)
  const b = track(g, singerFrames(g, { seconds: 60, transpose: 3 }))
  assert.equal(b.f.transpose, 3)
  assert.ok(b.median < 0.15, `key +3: median ${b.median}`)
})

test('phrase helpers', () => {
  const g = makeGuide({ seed: 3 })
  const p = g.phrases[2]
  const mid = (p.start + p.end) / 2
  assert.ok(Math.abs(phraseStart(g, mid) - p.start) < 0.05)
  assert.ok(voicedFraction(g, p.start, p.end) > 0.7)
  assert.equal(voicedFraction(g, 0, 3.5), 0)
})
