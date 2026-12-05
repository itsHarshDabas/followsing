import test from 'node:test'
import assert from 'node:assert/strict'
import { makeGuide, simulate, syncError } from './sim.js'

test('singer on the beat: music stays at about 1x', () => {
  const g = makeGuide({ seed: 3 })
  const log = simulate(g, { seconds: 60 })
  const rates = log.filter((l) => l.t > 5).map((l) => l.rate)
  assert.ok(Math.min(...rates) > 0.9 && Math.max(...rates) < 1.1, `${Math.min(...rates)}..${Math.max(...rates)}`)
  assert.ok(!log.some((l) => l.cmd?.type === 'wait'))
})

test('slow singer (0.85x): music slows down and stays with them', () => {
  const g = makeGuide({ seed: 5 })
  const log = simulate(g, { seconds: 70, singerTempo: () => 0.85 })
  const e = syncError(log, 20, 70, g)
  assert.ok(e.median < 0.2, `median ${e.median}`)
  assert.ok(e.p90 < 0.45, `p90 ${e.p90}`)
  const late = log.filter((l) => l.t > 30 && l.playing)
  const avg = late.reduce((s, l) => s + l.rate, 0) / late.length
  assert.ok(Math.abs(avg - 0.85) < 0.08, `average rate ${avg}`)
})

test('fast singer (1.15x): music speeds up', () => {
  const g = makeGuide({ seed: 6 })
  const log = simulate(g, { seconds: 60, singerTempo: () => 1.15 })
  const e = syncError(log, 20, 60, g)
  assert.ok(e.median < 0.2, `median ${e.median}`)
})

test('singer stops: music waits, then comes back in with them', () => {
  const g = makeGuide({ seed: 3 })
  // find a phrase well into the song and stop halfway through it
  const p = g.phrases.find((ph) => ph.start > 20 && ph.end - ph.start > 2.5)
  const stopAt = (p.start + p.end) / 2
  const log = simulate(g, { seconds: stopAt + 16, silences: [{ at: stopAt, for: 6, restartFrom: p.start }] })
  const waitIdx = log.findIndex((l) => l.cmd?.type === 'wait')
  assert.ok(waitIdx > 0, 'music should wait')
  assert.ok(log[waitIdx].t - stopAt < 1.6, `waited after ${log[waitIdx].t - stopAt}s`)
  const resume = log.find((l) => l.cmd?.type === 'resume')
  assert.ok(resume && resume.t >= stopAt + 6 && resume.t < stopAt + 6.3, 'resumes when they sing')
  assert.ok(Math.abs(resume.cmd.from - p.start) < 0.3, `resumed from ${resume.cmd.from} vs line start ${p.start}`)
  const e = syncError(log, stopAt + 7.5, stopAt + 16, g)
  assert.ok(e.median < 0.2, `after resume median ${e.median}`)
})

test('instrumental gaps play through without waiting', () => {
  const g = makeGuide({ seed: 3 })
  const log = simulate(g, { seconds: 4.5 })
  assert.ok(log.at(-1).playing)
  assert.ok(Math.abs(log.at(-1).music - 4.5) < 0.1)
})
