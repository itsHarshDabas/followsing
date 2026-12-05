import test from 'node:test'
import assert from 'node:assert/strict'
import { Wsola } from './wsola.js'
import { Yin, hzToMidi } from './pitch.js'

const SR = 44100
function tone(hz, sec) {
  const x = new Float32Array(Math.round(sec * SR))
  for (let i = 0; i < x.length; i++) x[i] = 0.4 * Math.sin((2 * Math.PI * hz * i) / SR) + 0.2 * Math.sin((4 * Math.PI * hz * i) / SR)
  return x
}
function run(w, rate, blocks) {
  const out = new Float32Array(blocks * 128)
  const positions = []
  for (let b = 0; b < blocks; b++) {
    const o = [new Float32Array(128)]
    positions.push(w.render(o, 128, rate))
    out.set(o[0], b * 128)
  }
  return { out, positions }
}

test('rate 1 reproduces the source exactly, from the seek point', () => {
  const x = tone(220, 2)
  const w = new Wsola([x], SR)
  w.seek(5000)
  const { out, positions } = run(w, 1, 200)
  assert.equal(positions[0], 5000)
  let maxErr = 0
  for (let i = 0; i < out.length; i++) maxErr = Math.max(maxErr, Math.abs(out[i] - x[5000 + i]))
  assert.ok(maxErr < 1e-5, `max error ${maxErr}`)
})

test('stretching keeps the pitch and moves through the song at the given rate', () => {
  const x = tone(330, 6)
  for (const rate of [0.75, 1.25]) {
    const w = new Wsola([x], SR)
    w.seek(0)
    const blocks = Math.round((2 * SR) / 128)
    const { out, positions } = run(w, rate, blocks)
    const advanced = positions.at(-1) - positions[0]
    const expected = (blocks - 1) * 128 * rate
    assert.ok(Math.abs(advanced - expected) < 1200, `rate ${rate}: moved ${advanced} vs ${expected}`)
    // pitch of the output (downsample by 4 for YIN)
    const ds = new Float32Array(Math.floor(out.length / 4)).map((_, i) => out[i * 4])
    const yin = new Yin(SR / 4)
    const { hz } = yin.detect(ds, 4000)
    assert.ok(Math.abs(hzToMidi(hz) - hzToMidi(330)) < 0.1, `rate ${rate}: ${hz} Hz`)
    // no clicks: sample-to-sample jumps stay within what the tone itself does
    let jump = 0
    for (let i = 2000; i < out.length; i++) jump = Math.max(jump, Math.abs(out[i] - out[i - 1]))
    assert.ok(jump < 0.05, `rate ${rate}: max step ${jump}`)
  }
})
