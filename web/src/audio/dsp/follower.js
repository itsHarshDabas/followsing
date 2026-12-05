// Score follower: where in the song is the singer right now?
//
// A left-to-right probabilistic aligner (an HMM forward filter, the online
// cousin of DTW) over the song's vocal melody. The state is "which 20 ms frame
// of the original vocal am I singing"; every mic frame we
//   1. predict: move the belief forward by the expected tempo, with a little
//      spread so faster/slower singing is allowed;
//   2. update: weight each reference frame by how well its note matches the
//      note you're singing (octave-folded, so singing an octave down is fine,
//      and with a learned key shift if you sing in a different key).
// Silence and unpitched sounds skip the update, so the belief just coasts.
//
// Pure JS, no DOM. Tested with `node --test`.

const KERNEL = [0.06, 0.22, 0.44, 0.22, 0.06] // spread per step, centred on the shift
const HALF = 2
const WINDOW = 300 // frames either side of the peak that we keep track of (±6 s)

/** distance between two pitches in semitones, ignoring octaves: 0..6 */
export function foldedDistance(a, b) {
  let d = (((a - b) % 12) + 12) % 12
  return d > 6 ? 12 - d : d
}

export class Follower {
  /**
   * @param guide { midi: Float32Array (NaN = no voice), hop: seconds per frame }
   */
  constructor(guide, { sigma = 0.9, floor = 0.04, unvoicedLike = 0.1 } = {}) {
    this.midi = guide.midi
    this.hop = guide.hop
    this.n = guide.midi.length
    this.sigma = sigma
    this.floor = floor
    this.unvoicedLike = unvoicedLike
    this.b = new Float64Array(this.n)
    this.tmp = new Float64Array(this.n)
    this.lo = 0
    this.hi = -1
    // key shift: running log-evidence for each of the 12 possible shifts
    this.keyScore = new Float64Array(12)
    this.transpose = 0
    this.reset(0)
  }

  /** Put the belief around song time `sec` with a spread of `spreadSec`. */
  reset(sec, spreadSec = 0.6, { keepKey = true } = {}) {
    this.b.fill(0)
    const c = sec / this.hop
    const s = Math.max(1, spreadSec / this.hop)
    this.lo = Math.max(0, Math.floor(c - 3 * s))
    this.hi = Math.min(this.n - 1, Math.ceil(c + 3 * s))
    let sum = 0
    for (let j = this.lo; j <= this.hi; j++) {
      const z = (j - c) / s
      this.b[j] = Math.exp(-0.5 * z * z)
      sum += this.b[j]
    }
    if (sum > 0) for (let j = this.lo; j <= this.hi; j++) this.b[j] /= sum
    if (!keepKey) {
      this.keyScore.fill(0)
      this.transpose = 0
    }
    this.voicedRun = 0
    this.estimate()
  }

  /** Re-centre on several candidate times (e.g. "start of this phrase" or "where we paused"). */
  resetMixture(points) {
    this.b.fill(0)
    let lo = this.n
    let hi = 0
    for (const { sec, spread = 0.4, weight = 1 } of points) {
      const c = sec / this.hop
      const s = Math.max(1, spread / this.hop)
      const a = Math.max(0, Math.floor(c - 3 * s))
      const z1 = Math.min(this.n - 1, Math.ceil(c + 3 * s))
      for (let j = a; j <= z1; j++) {
        const z = (j - c) / s
        this.b[j] += (weight * Math.exp(-0.5 * z * z)) / s
      }
      lo = Math.min(lo, a)
      hi = Math.max(hi, z1)
    }
    this.lo = lo
    this.hi = hi
    this.normalise()
    this.voicedRun = 0
    this.estimate()
  }

  /**
   * Advance one mic frame.
   * @param midi  your pitch this frame, or NaN if no pitch
   * @param rate  reference frames to move per mic frame (the music's playback rate)
   */
  step(midi, rate = 1) {
    this.predict(rate)
    if (midi === midi) {
      this.scoreKeys(midi)
      this.update(midi)
    }
    this.normalise()
    this.estimate()
    return this
  }

  /** Coast without listening (e.g. while you're silent but the music plays). */
  coast(rate = 1) {
    this.predict(rate)
    this.normalise()
    this.estimate()
    return this
  }

  predict(rate) {
    const { b, tmp, n } = this
    const lo = Math.max(0, this.lo)
    const hi = Math.min(n - 1, this.hi + Math.ceil(rate) + HALF + 1)
    const newLo = Math.max(0, Math.floor(this.lo + rate) - HALF - 1)
    for (let j = newLo; j <= hi; j++) tmp[j] = 0
    const whole = Math.floor(rate)
    const frac = rate - whole
    for (let j = lo; j <= this.hi; j++) {
      const p = b[j]
      if (p < 1e-12) continue
      // split p between j+whole and j+whole+1, then spread with the kernel
      for (let k = -HALF; k <= HALF; k++) {
        const w = KERNEL[k + HALF] * p
        const a = j + whole + k
        if (a >= 0 && a < n) tmp[a] += w * (1 - frac)
        if (a + 1 >= 0 && a + 1 < n) tmp[a + 1] += w * frac
      }
    }
    for (let j = this.lo; j < newLo; j++) b[j] = 0
    for (let j = newLo; j <= hi; j++) b[j] = tmp[j]
    this.lo = newLo
    this.hi = hi
  }

  update(sung) {
    const { b, midi, sigma, floor } = this
    const target = sung - this.transpose
    const inv = 1 / (2 * sigma * sigma)
    for (let j = this.lo; j <= this.hi; j++) {
      const r = midi[j]
      let like
      if (r === r) {
        const d = foldedDistance(target, r)
        like = floor + (1 - floor) * Math.exp(-d * d * inv)
      } else {
        like = this.unvoicedLike
      }
      b[j] *= like
    }
  }

  normalise() {
    const { b } = this
    let sum = 0
    for (let j = this.lo; j <= this.hi; j++) sum += b[j]
    if (!(sum > 1e-300)) {
      // lost everything (shouldn't happen): flatten around the old estimate
      this.reset(this.pos ?? 0, 1)
      return
    }
    const inv = 1 / sum
    let peak = 0
    let arg = this.lo
    for (let j = this.lo; j <= this.hi; j++) {
      b[j] *= inv
      if (b[j] > peak) {
        peak = b[j]
        arg = j
      }
    }
    // trim the tracked range to a window around the peak
    const lo = Math.max(0, arg - WINDOW)
    const hi = Math.min(this.n - 1, arg + WINDOW)
    for (let j = this.lo; j < lo; j++) b[j] = 0
    for (let j = hi + 1; j <= this.hi; j++) b[j] = 0
    this.lo = Math.max(this.lo, lo)
    this.hi = Math.min(this.hi, hi)
    this.arg = arg
  }

  estimate() {
    const { b } = this
    const arg = this.arg ?? this.lo
    const r = Math.round(0.3 / this.hop)
    let m = 0
    let w = 0
    for (let j = Math.max(this.lo, arg - r); j <= Math.min(this.hi, arg + r); j++) {
      m += b[j] * j
      w += b[j]
    }
    this.confidence = w
    this.pos = (w > 0 ? m / w : arg) * this.hop
  }

  /**
   * Which key are you singing in? For each of the 12 shifts, how well would
   * the current belief have predicted this note? Keep a decaying score and
   * switch only when another shift is clearly better. Karaoke singers almost
   * always sing in the song's key (or an octave away), so shift 0 gets a head
   * start.
   */
  scoreKeys(sung) {
    const { b, midi, sigma, floor, keyScore } = this
    const inv = 1 / (2 * sigma * sigma)
    const decay = 0.985
    for (let k = 0; k < 12; k++) {
      const shift = k > 6 ? k - 12 : k
      const target = sung - shift
      let ev = 0
      for (let j = this.lo; j <= this.hi; j++) {
        const p = b[j]
        if (p < 1e-9) continue
        const r = midi[j]
        if (r === r) {
          const d = foldedDistance(target, r)
          ev += p * (floor + (1 - floor) * Math.exp(-d * d * inv))
        } else ev += p * this.unvoicedLike
      }
      keyScore[k] = keyScore[k] * decay + Math.log(ev + 1e-9)
    }
    const cur = ((this.transpose % 12) + 12) % 12
    let best = cur
    for (let k = 0; k < 12; k++) if (keyScore[k] > keyScore[best]) best = k
    const bias = cur === 0 ? 8 : 3 // nats of hysteresis
    if (best !== cur && keyScore[best] > keyScore[cur] + bias) this.transpose = best > 6 ? best - 12 : best
  }
}

/** Fraction of guide frames that are voiced in [a, b) seconds. */
export function voicedFraction(guide, a, b) {
  const i0 = Math.max(0, Math.floor(a / guide.hop))
  const i1 = Math.min(guide.midi.length, Math.ceil(b / guide.hop))
  if (i1 <= i0) return 0
  let v = 0
  for (let i = i0; i < i1; i++) if (guide.midi[i] === guide.midi[i]) v++
  return v / (i1 - i0)
}

/**
 * Start of the vocal phrase that contains (or comes right after) `sec`:
 * walks back to the last gap of at least `gap` seconds in the guide.
 */
export function phraseStart(guide, sec, gap = 0.35) {
  const g = Math.round(gap / guide.hop)
  let j = Math.min(guide.midi.length - 1, Math.max(0, Math.round(sec / guide.hop)))
  // if we're in a gap, the phrase is the next one
  if (guide.midi[j] !== guide.midi[j]) {
    let k = j
    while (k < guide.midi.length && guide.midi[k] !== guide.midi[k]) k++
    if (k < guide.midi.length && (k - j) * guide.hop < 1.5) return k * guide.hop
  }
  let silent = 0
  for (let k = j; k >= 0; k--) {
    if (guide.midi[k] !== guide.midi[k]) {
      if (++silent >= g) return (k + silent) * guide.hop
    } else silent = 0
  }
  return 0
}
