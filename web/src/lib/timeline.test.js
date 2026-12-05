import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lineAt, wordProgress, gapCountdown, formatTime, normaliseSong } from './timeline.js'

const lines = [
  { start: 10, end: 14 },
  { start: 15, end: 19 },
  { start: 30, end: 34 },
]

test('lineAt finds the last started line', () => {
  assert.equal(lineAt(lines, 0), -1)
  assert.equal(lineAt(lines, 10), 0)
  assert.equal(lineAt(lines, 16), 1)
  assert.equal(lineAt(lines, 99), 2)
})

test('wordProgress clamps', () => {
  const w = { start: 1, end: 3 }
  assert.equal(wordProgress(w, 0), 0)
  assert.equal(wordProgress(w, 2), 0.5)
  assert.equal(wordProgress(w, 5), 1)
})

test('gapCountdown shows only before a long gap ends', () => {
  assert.deepEqual(gapCountdown(lines, 8), { index: 0, remaining: 2 })
  assert.equal(gapCountdown(lines, 5), null) // too early
  assert.equal(gapCountdown(lines, 14.5), null) // short gap
  assert.equal(gapCountdown(lines, 28).index, 2)
})

test('formatTime', () => {
  assert.equal(formatTime(65.4), '1:05')
})

test('normaliseSong fills missing words', () => {
  const s = normaliseSong({ script: 'arabic', lines: [{ start: 2, end: 4, text: 'x' }, { start: 1, text: '' }] })
  assert.equal(s.lines.length, 1)
  assert.equal(s.lines[0].words[0].end, 4)
  assert.equal(s.rtl, true)
})
