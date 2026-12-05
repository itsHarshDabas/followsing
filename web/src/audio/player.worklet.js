// AudioWorklet: plays the instrumental at a variable tempo, pitch unchanged.
//
// Holds the decoded channels, renders through WSOLA, and fades for 30 ms on
// every start, stop and jump so nothing clicks. Every few blocks it posts
//   { type: 'pos', t, pos, rate, playing }
// meaning "at AudioContext time t, the sample being rendered is song second
// `pos`, moving at `rate`". The main thread extrapolates between reports.
import { Wsola } from './dsp/wsola.js'

const FADE_SEC = 0.03
const REPORT_EVERY = 3 // blocks (~9 ms at 44.1 kHz)
const MAX_SLEW = 1.5 // rate units per second: tempo glides, never jumps

class PlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.w = null
    this.playing = false
    this.gain = 0
    this.gainTarget = 0
    this.rate = 1
    this.rateTarget = 1
    this.pendingSeek = null // seconds; applied once faded out
    this.block = 0
    this.seq = 0
    this.lastPos = 0
    this.port.onmessage = (e) => this.onMessage(e.data)
  }

  onMessage(m) {
    switch (m.type) {
      case 'load':
        this.w = new Wsola(m.channels, sampleRate)
        this.playing = false
        this.gain = this.gainTarget = 0
        break
      case 'play':
        if (!this.w) return
        this.w.seek(Math.round(m.from * sampleRate))
        this.rate = this.rateTarget = m.rate ?? this.rateTarget
        this.playing = true
        this.gain = 0
        this.gainTarget = 1
        this.pendingSeek = null
        this.stopWhenSilent = false
        this.seq = m.seq
        this.report(true)
        break
      case 'pause':
        this.gainTarget = 0
        this.stopWhenSilent = true
        break
      case 'seek':
        if (!this.w) return
        if (!this.playing) {
          this.w.seek(Math.round(m.to * sampleRate))
          this.seq = m.seq
        } else {
          this.pendingSeek = m.to
          this.pendingSeq = m.seq
          this.gainTarget = 0
        }
        break
      case 'rate':
        this.rateTarget = Math.max(0.5, Math.min(2, m.rate))
        if (m.immediate) this.rate = this.rateTarget
        break
    }
  }

  report(force = false) {
    if (!force && ++this.block % REPORT_EVERY) return
    this.port.postMessage({
      type: 'pos',
      t: currentTime,
      pos: this.lastPos / sampleRate,
      rate: this.rate,
      playing: this.playing,
      seq: this.seq,
    })
  }

  process(_inputs, outputs) {
    const out = outputs[0]
    const n = out[0].length
    if (!this.w || !this.playing) {
      for (const c of out) c.fill(0)
      return true
    }
    // glide the tempo
    const maxStep = (MAX_SLEW * n) / sampleRate
    this.rate += Math.max(-maxStep, Math.min(maxStep, this.rateTarget - this.rate))

    this.lastPos = this.w.render(out, n, this.rate)

    // fades
    const step = 1 / (FADE_SEC * sampleRate)
    let g = this.gain
    for (let i = 0; i < n; i++) {
      if (g < this.gainTarget) g = Math.min(this.gainTarget, g + step)
      else if (g > this.gainTarget) g = Math.max(this.gainTarget, g - step)
      for (const c of out) c[i] *= g
    }
    this.gain = g
    if (g === 0 && this.gainTarget === 0) {
      if (this.pendingSeek != null) {
        this.w.seek(Math.round(this.pendingSeek * sampleRate))
        this.pendingSeek = null
        this.seq = this.pendingSeq
        this.gainTarget = 1
        this.lastPos = this.w.pos + this.w.hop
        this.report(true)
        return true
      }
      if (this.stopWhenSilent) {
        this.stopWhenSilent = false
        this.playing = false
        this.report(true)
        return true
      }
    }
    if (this.w.ended) {
      this.playing = false
      this.port.postMessage({ type: 'ended' })
    }
    this.report()
    return true
  }
}

registerProcessor('followsing-player', PlayerProcessor)
