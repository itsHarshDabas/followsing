// WSOLA time-stretcher: plays a buffer faster or slower without changing
// its pitch (Verhelst & Roelands, 1993).
//
// Output is built from overlapping Hann-windowed grains (50% overlap). The
// next grain is taken from about `rate` × hop further into the source, nudged
// by up to ±`tolerance` samples to where it best lines up with the natural
// continuation of the previous grain, so the waveforms join without phasing.
// At rate 1 the best match is the natural continuation itself, so the output
// is the source sample for sample.
//
// Pure JS, no Web Audio: used inside the player AudioWorklet and in tests.

export class Wsola {
  /** @param channels Float32Array[] (1 or 2), all the same length */
  constructor(channels, sampleRate) {
    this.ch = channels
    this.len = channels[0].length
    this.sr = sampleRate
    let N = 1024
    while (N < 0.042 * sampleRate) N *= 2 // ~46 ms grains at 44.1/48 kHz
    this.N = N
    this.hop = N / 2
    this.tol = N / 8
    this.win = new Float32Array(N)
    for (let i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N) // periodic Hann
    this.acc = channels.map(() => new Float32Array(N))
    this.q = channels.map(() => new Float32Array(this.hop))
    this.qPos = 0 // samples of q already handed out
    this.qLen = 0
    this.seek(0)
  }

  /** Jump to source sample `pos`. */
  seek(pos) {
    // start one hop early: the first grain's fade-in half is dropped, so the
    // first sample heard is exactly `pos`
    this.pos = Math.max(0, Math.min(pos, this.len)) - this.hop
    this.prev = -1 // no previous grain: next one starts exactly at pos
    for (const a of this.acc) a.fill(0)
    this.qPos = this.qLen = 0
    // prime: the first grain only fills the second half of the window
    this.first = true
    this.qNominal = this.pos
    this.qRate = 1
  }

  get ended() {
    return this.pos >= this.len && this.qPos >= this.qLen
  }

  /**
   * Fill `out` (array of Float32Array per output channel) with `n` samples
   * starting at `offset`, stretched by `rate` (>1 = faster). Returns the
   * source position (in samples) of the first sample written.
   */
  render(out, n, rate, offset = 0) {
    let startPos = -1
    let w = 0
    while (w < n) {
      if (this.qPos >= this.qLen) this.grain(rate)
      if (startPos < 0) startPos = this.qNominal + this.qPos * this.qRate
      const take = Math.min(n - w, this.qLen - this.qPos)
      for (let c = 0; c < out.length; c++) {
        const src = this.q[Math.min(c, this.q.length - 1)]
        const dst = out[c]
        for (let k = 0; k < take; k++) dst[offset + w + k] = src[this.qPos + k]
      }
      this.qPos += take
      w += take
    }
    return startPos
  }

  /** Make the next `hop` output samples. */
  grain(rate) {
    const { N, hop, win, acc, ch } = this
    const target = Math.round(this.pos)
    let at = target
    if (this.prev >= 0) at = this.bestMatch(this.prev + hop, target)
    for (let c = 0; c < ch.length; c++) {
      const a = acc[c]
      const s = ch[c]
      for (let i = 0; i < N; i++) {
        const j = at + i
        if (j >= 0 && j < this.len) a[i] += s[j] * win[i]
      }
    }
    // the first hop of the accumulator is complete
    for (let c = 0; c < ch.length; c++) {
      const a = acc[c]
      this.q[c].set(a.subarray(0, hop))
      a.copyWithin(0, hop)
      a.fill(0, N - hop)
    }
    this.qNominal = this.pos
    this.qRate = rate
    this.qPos = 0
    this.qLen = hop
    if (this.first) {
      // the very first grain's first half is a fade-in from silence; skip it
      this.first = false
      this.prev = at
      this.pos += hop * rate
      return this.grain(rate)
    }
    this.prev = at
    this.pos = Math.min(this.len + N, this.pos + hop * rate)
  }

  /**
   * Find the start within target ± tol whose first half best matches the
   * natural continuation at `nat` (normalised cross-correlation on a mono mix,
   * every 4th sample; coarse step 2, then refine).
   */
  bestMatch(nat, target) {
    const { tol, hop } = this
    if (nat === target) return nat
    const lo = target - tol
    const hi = target + tol
    const score = (p) => {
      let xy = 0
      let yy = 0
      for (let i = 0; i < hop; i += 4) {
        const x = this.mono(nat + i)
        const y = this.mono(p + i)
        xy += x * y
        yy += y * y
      }
      return yy > 1e-9 ? xy / Math.sqrt(yy) : 0
    }
    // natural continuation is ideal whenever it's within reach
    if (nat >= lo && nat <= hi) return nat
    let best = target
    let bs = -Infinity
    for (let p = lo; p <= hi; p += 2) {
      const s = score(p)
      if (s > bs) {
        bs = s
        best = p
      }
    }
    for (const p of [best - 1, best + 1]) {
      const s = score(p)
      if (s > bs) {
        bs = s
        best = p
      }
    }
    return best
  }

  mono(j) {
    if (j < 0 || j >= this.len) return 0
    const c = this.ch
    return c.length > 1 ? c[0][j] + c[1][j] : c[0][j]
  }
}
