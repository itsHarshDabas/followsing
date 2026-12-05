// Pitch + loudness analysis shared by the mic worklet (live, your voice) and
// the reference worker (offline, the song's vocal stem). Both sides use the
// exact same code so their features are directly comparable.
//
// Pure functions and small classes only: no DOM, no Web Audio. Tested with
// `node --test`.

export const MIN_HZ = 70
export const MAX_HZ = 1000
export const HOP_SEC = 0.02 // one feature frame every 20 ms (50 per second)
export const WIN_SEC = 0.04 // analysis window: 40 ms, enough for two periods at 50 Hz

/** Default analysis sample rate. Voices sit well below 5.5 kHz. */
export const ANALYSIS_RATE = 11025

/**
 * YIN fundamental-frequency estimator (de Cheveigné & Kawahara, 2002).
 *
 * Returns { hz, aperiodicity } where hz is 0 if no confident pitch was found.
 * `aperiodicity` is the normalised difference at the chosen lag: near 0 for a
 * clean periodic voice, near 1 for noise.
 */
export class Yin {
  constructor(sampleRate, { minHz = MIN_HZ, maxHz = MAX_HZ, winSec = WIN_SEC, threshold = 0.15 } = {}) {
    this.sr = sampleRate
    this.win = Math.round(winSec * sampleRate)
    this.tauMin = Math.max(2, Math.floor(sampleRate / maxHz))
    this.tauMax = Math.ceil(sampleRate / minHz)
    this.threshold = threshold
    this.d = new Float32Array(this.tauMax + 2)
    /** samples needed per call */
    this.size = this.win + this.tauMax + 2
  }

  /** `x` must hold at least `this.size` samples starting at `off`. */
  detect(x, off = 0) {
    const { win, tauMin, tauMax, d } = this
    // Difference function d(tau) = sum (x[j] - x[j+tau])^2
    d[0] = 0
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      let s = 0
      for (let j = 0; j < win; j++) {
        const v = x[off + j] - x[off + j + tau]
        s += v * v
      }
      d[tau] = s
    }
    // Cumulative mean normalised difference, in place
    let run = 0
    d[0] = 1
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      run += d[tau]
      d[tau] = run > 0 ? (d[tau] * tau) / run : 1
    }
    // First dip under the threshold (then walk to its local minimum)
    let best = -1
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (d[tau] < this.threshold) {
        while (tau + 1 <= tauMax && d[tau + 1] < d[tau]) tau++
        best = tau
        break
      }
    }
    if (best < 0) {
      // No dip under the threshold: report the global minimum's aperiodicity only.
      let m = 1
      for (let tau = tauMin; tau <= tauMax; tau++) if (d[tau] < m) m = d[tau]
      return { hz: 0, aperiodicity: m }
    }
    // Parabolic interpolation around the minimum
    const a = d[best - 1]
    const b = d[best]
    const c = d[best + 1]
    const den = a - 2 * b + c
    const shift = den > 1e-12 ? (0.5 * (a - c)) / den : 0
    const tau = best + Math.max(-0.5, Math.min(0.5, shift))
    return { hz: this.sr / tau, aperiodicity: b }
  }
}

/** Root-mean-square level of x[off .. off+n) in dBFS (floored at -120). */
export function rmsDb(x, off, n) {
  let s = 0
  for (let i = 0; i < n; i++) {
    const v = x[off + i]
    s += v * v
  }
  const r = Math.sqrt(s / Math.max(1, n))
  return r > 1e-6 ? 20 * Math.log10(r) : -120
}

export const hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440)
export const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12)

/**
 * Integer-factor decimator with a 4th-order Butterworth low-pass in front
 * (two biquads), so the live mic can be brought down to ~11-12 kHz cheaply.
 */
export class Decimator {
  constructor(inRate, targetRate = ANALYSIS_RATE) {
    this.factor = Math.max(1, Math.round(inRate / targetRate))
    this.outRate = inRate / this.factor
    this.phase = 0
    const fc = (0.45 * this.outRate) / inRate // normalised cutoff
    this.stages = [0.5412, 1.3066].map((q2) => biquadLowpass(fc, 1 / q2))
  }

  /** Push input samples; calls emit(sample) for each output sample. */
  process(input, emit) {
    const st = this.stages
    for (let i = 0; i < input.length; i++) {
      let v = input[i]
      for (let k = 0; k < st.length; k++) {
        const s = st[k]
        const y = s.b0 * v + s.z1
        s.z1 = s.b1 * v - s.a1 * y + s.z2
        s.z2 = s.b2 * v - s.a2 * y
        v = y
      }
      if (++this.phase >= this.factor) {
        this.phase = 0
        emit(v)
      }
    }
  }
}

function biquadLowpass(fc, q) {
  const w = 2 * Math.PI * fc
  const cos = Math.cos(w)
  const alpha = Math.sin(w) / (2 * q)
  const a0 = 1 + alpha
  return {
    b0: (1 - cos) / 2 / a0,
    b1: (1 - cos) / a0,
    b2: (1 - cos) / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
    z1: 0,
    z2: 0,
  }
}

/**
 * Turns a stream of samples (already at the analysis rate) into feature
 * frames every HOP_SEC: { hz, aperiodicity, db }.
 */
export class FrameAnalyzer {
  constructor(sampleRate) {
    this.sr = sampleRate
    this.yin = new Yin(sampleRate)
    this.hop = Math.round(HOP_SEC * sampleRate)
    this.size = this.yin.size
    this.buf = new Float32Array(this.size + this.hop * 4)
    this.fill = 0
    this.sinceHop = 0
  }

  /** Push one sample. Returns a frame object when a hop completes, else null. */
  push(v) {
    if (this.fill === this.buf.length) {
      // slide the window left by one hop
      this.buf.copyWithin(0, this.hop)
      this.fill -= this.hop
    }
    this.buf[this.fill++] = v
    if (++this.sinceHop < this.hop || this.fill < this.size) return null
    this.sinceHop = 0
    const off = this.fill - this.size
    const { hz, aperiodicity } = this.yin.detect(this.buf, off)
    // loudness over the most recent window only
    const db = rmsDb(this.buf, this.fill - this.yin.win, this.yin.win)
    return { hz, aperiodicity, db }
  }
}

/**
 * Decides "are you singing?" from loudness + periodicity, with an adaptive
 * noise floor and hysteresis so breaths and room noise don't flicker it.
 */
export class VoiceGate {
  constructor({ minDb = -58, aboveFloorDb = 12, attackFrames = 3, releaseFrames = 12 } = {}) {
    this.floor = -70
    this.minDb = minDb
    this.aboveFloorDb = aboveFloorDb
    this.attack = attackFrames
    this.release = releaseFrames
    this.on = false
    this.count = 0
  }

  /** Returns { voiced, singing }: voiced = this frame has usable pitch. */
  push({ hz, aperiodicity, db }) {
    // Floor follows quiet frames quickly and loud ones very slowly.
    const rate = db < this.floor ? 0.25 : 0.002
    this.floor += (db - this.floor) * rate
    this.floor = Math.min(this.floor, -30)
    const loud = db > this.minDb && db > this.floor + this.aboveFloorDb
    const voiced = loud && hz > 0 && aperiodicity < 0.25
    // hysteresis on "singing": quick to start, slower to stop
    if (voiced === this.on) this.count = 0
    else if (++this.count >= (voiced ? this.attack : this.release)) {
      this.on = voiced
      this.count = 0
    }
    return { voiced, singing: this.on }
  }
}
