// Web Worker: turns the song's vocal stem into a "guide": the original
// singer's melody, one pitch per 20 ms frame (NaN where nobody sings).
// Uses the very same analysis as the live mic, so the two line up.
import { FrameAnalyzer } from './dsp/pitch.js'
import { buildGuide } from './dsp/guide.js'

self.onmessage = (e) => {
  const { samples, sampleRate } = e.data
  const an = new FrameAnalyzer(sampleRate)
  const frames = []
  for (let i = 0; i < samples.length; i++) {
    const f = an.push(samples[i])
    if (f) frames.push(f)
  }
  const guide = buildGuide(frames, { hop: an.hop / sampleRate, lead: an.size / sampleRate })
  self.postMessage(guide, [guide.midi.buffer])
}
