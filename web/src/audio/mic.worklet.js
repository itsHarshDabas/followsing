// AudioWorklet: listens to the mic on the audio thread.
//
// Downsamples to ~11 kHz, runs YIN + a loudness gate every 20 ms, and posts
// one tiny message per frame to the main thread:
//   { t, hz, ap, db, voiced, singing }
// where `t` is the AudioContext time at the end of the analysed frame.
// No audio ever leaves this thread or the machine.
import { Decimator, FrameAnalyzer, VoiceGate } from './dsp/pitch.js'

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.dec = new Decimator(sampleRate)
    this.an = new FrameAnalyzer(this.dec.outRate)
    this.gate = new VoiceGate()
    this.alive = true
    this.port.onmessage = (e) => {
      if (e.data?.type === 'stop') this.alive = false
    }
    this.port.postMessage({ type: 'ready', analysisRate: this.dec.outRate })
  }

  process(inputs) {
    const ch = inputs[0]?.[0]
    if (ch) {
      let n = 0
      const blockEnd = currentTime + ch.length / sampleRate
      const total = Math.ceil(ch.length / this.dec.factor)
      this.dec.process(ch, (v) => {
        n++
        const f = this.an.push(v)
        if (!f) return
        const g = this.gate.push(f)
        // time of this decimated sample within the block
        const t = blockEnd - (total - n) / this.dec.outRate
        this.port.postMessage({
          type: 'frame',
          t,
          hz: g.voiced ? f.hz : 0,
          ap: f.aperiodicity,
          db: f.db,
          voiced: g.voiced,
          singing: g.singing,
        })
      })
    }
    return this.alive
  }
}

registerProcessor('followsing-mic', MicProcessor)
