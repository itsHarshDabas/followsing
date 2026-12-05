import test from 'node:test'
import assert from 'node:assert/strict'
import { breaths, makeGuide, simulate, syncError } from './sim.js'

test('singer on the beat: music stays at about 1x', () => {
  const g = makeGuide({ seed: 3 })
  const log = simulate(g, { seconds: 60 })
  const rates = log.filter((l) => l.t > 5).map((l) => l.rate)
  assert.ok(Math.min(...rates) > 0.88 && Math.max(...rates) < 1.15, `${Math.min(...rates)}..${Math.max(...rates)}`)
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

test('singer stops mid-line: music waits, then carries on from there (no replay)', () => {
  const g = makeGuide({ seed: 3 })
  const p = g.phrases.find((ph) => ph.start > 20 && ph.end - ph.start > 3.5)
  const stopAt = p.start + 2.6
  // they pick up where they left off
  const log = simulate(g, { seconds: stopAt + 16, silences: [{ at: stopAt, for: 6, restartFrom: stopAt }] })
  const wait = log.find((l) => l.cmd?.type === 'wait')
  assert.ok(wait, 'music should wait')
  assert.ok(wait.t - stopAt < 2.4, `waited after ${wait.t - stopAt}s`)
  const resume = log.find((l) => l.cmd?.type === 'resume')
  assert.ok(resume && resume.t >= stopAt + 6 && resume.t < stopAt + 6.3, 'resumes when they sing')
  assert.ok(resume.cmd.from > stopAt - 0.4, `resumed from ${resume.cmd.from}, stopped at ${stopAt}`)
  const e = syncError(log, stopAt + 8, stopAt + 16, g)
  assert.ok(e.median < 0.2, `after resume median ${e.median}`)
})

test('singer misses the start of a line: music waits and comes in with them from the line start', () => {
  const g = makeGuide({ seed: 3 })
  const p = g.phrases.find((ph) => ph.start > 20 && ph.end - ph.start > 2.5)
  const log = simulate(g, { seconds: p.start + 14, silences: [{ at: p.start - 0.3, for: 5, restartFrom: p.start }] })
  const resume = log.find((l) => l.cmd?.type === 'resume')
  assert.ok(resume, 'should wait and resume')
  assert.ok(Math.abs(resume.cmd.from - p.start) < 0.3, `resumed from ${resume.cmd.from} vs line start ${p.start}`)
})

test('breathing and skipped notes mid-line never pause or replay', () => {
  for (const [seed, tempo] of [[3, 1], [7, 0.9], [8, 1.1]]) {
    const g = makeGuide({ seed, seconds: 90 })
    const log = simulate(g, { seconds: 85, singerTempo: () => tempo, silences: breaths(85, { seed }) })
    const bad = log.filter((l) => l.cmd && l.cmd.type !== 'rate')
    assert.equal(bad.length, 0, `tempo ${tempo}: ${bad.map((l) => l.cmd.type).join(',')}`)
    assert.ok(syncError(log, 10, 85, g).median < 0.1)
  }
})

test('adapts quickly when you change pace', () => {
  const g = makeGuide({ seed: 9, seconds: 90 })
  const log = simulate(g, { seconds: 70, singerTempo: (t) => (t < 30 ? 1 : 0.8) })
  // within 4 s of slowing down the music is back with you (p90 includes drift
  // across an instrumental gap, where there's nothing to hear)
  const e = syncError(log, 34, 70, g)
  assert.ok(e.p90 < 0.35, `p90 after change ${e.p90}`)
})

test('instrumental gaps play through without waiting', () => {
  const g = makeGuide({ seed: 3 })
  const log = simulate(g, { seconds: 4.5 })
  assert.ok(log.at(-1).playing)
  assert.ok(Math.abs(log.at(-1).music - 4.5) < 0.1)
})
