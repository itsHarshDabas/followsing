import test from 'node:test'
import assert from 'node:assert/strict'
import { Decimator, FrameAnalyzer, VoiceGate, Yin, hzToMidi } from './pitch.js'

function tone(hz, sec, sr, { harmonics = 4, amp = 0.3, noise = 0 } = {}) {
  const n = Math.round(sec * sr)
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let v = 0
    for (let h = 1; h <= harmonics; h++) v += Math.sin((2 * Math.PI * hz * h * i) / sr) / h
    x[i] = amp * v + noise * (Math.random() * 2 - 1)
  }
  return x
}

test('YIN finds the pitch of harmonic tones across the vocal range', () => {
  const sr = 11025
  const yin = new Yin(sr)
  for (const hz of [82, 110, 196, 262, 440, 660]) {
    const x = tone(hz, 0.2, sr)
    const r = yin.detect(x, 100)
    assert.ok(Math.abs(hzToMidi(r.hz) - hzToMidi(hz)) < 0.15, `${hz} Hz -> ${r.hz}`)
  }
})

test('YIN reports no pitch for noise', () => {
  const sr = 11025
  const x = new Float32Array(2000).map(() => Math.random() * 2 - 1)
  assert.equal(new Yin(sr).detect(x, 0).hz, 0)
})

test('mic path: 48 kHz -> decimate -> frames every 20 ms', () => {
  const dec = new Decimator(48000)
  assert.equal(dec.factor, 4)
  const an = new FrameAnalyzer(dec.outRate)
  const x = tone(233, 1, 48000, { noise: 0.01 })
  const frames = []
  dec.process(x, (v) => {
    const f = an.push(v)
    if (f) frames.push(f)
  })
  assert.ok(frames.length >= 45 && frames.length <= 50, `${frames.length} frames`)
  const good = frames.slice(3).filter((f) => Math.abs(hzToMidi(f.hz) - hzToMidi(233)) < 0.2)
  assert.ok(good.length >= frames.length - 5)
  assert.ok(frames[10].db > -20 && frames[10].db < 0)
})

test('voice gate: quiet room is not singing, a held note is', () => {
  const gate = new VoiceGate()
  let st
  for (let i = 0; i < 100; i++) st = gate.push({ hz: 0, aperiodicity: 0.9, db: -65 })
  assert.equal(st.singing, false)
  for (let i = 0; i < 10; i++) st = gate.push({ hz: 220, aperiodicity: 0.05, db: -25 })
  assert.equal(st.singing, true)
  // a short breath keeps "singing" on, a long silence turns it off
  for (let i = 0; i < 5; i++) st = gate.push({ hz: 0, aperiodicity: 0.9, db: -65 })
  assert.equal(st.singing, true)
  for (let i = 0; i < 20; i++) st = gate.push({ hz: 0, aperiodicity: 0.9, db: -65 })
  assert.equal(st.singing, false)
})
