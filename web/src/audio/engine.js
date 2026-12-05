import playerWorkletUrl from './player.worklet.js?worker&url'

const HISTORY = 256 // position reports kept for positionAt()

/**
 * PlaybackEngine — owns the AudioContext and the instrumental.
 *
 * The instrumental plays inside an AudioWorklet (`player.worklet.js`) that can
 * change tempo without changing pitch, so the music can follow the singer.
 *
 * The audio clock is still the single source of truth. The worklet reports
 * "at AudioContext time t the song is at position p, moving at rate r" every
 * few milliseconds; between reports we extrapolate:
 *
 *     position = p + (ctx.currentTime - t) * r        (while playing)
 *     position = pausedAt                             (while paused)
 *
 * React only hears about coarse changes (playing / paused / loaded) through
 * `subscribe`.
 */
export class PlaybackEngine {
  constructor() {
    this.ctx = null
    this.node = null
    this.gain = null
    this.analyser = null
    this.loaded = false
    this._duration = 0
    this.playing = false
    this.pausedAt = 0
    this.rate = 1 // the rate we asked for
    this.listeners = new Set()
    this.loadToken = 0
    this.seq = 0
    this.hist = { t: new Float64Array(HISTORY), pos: new Float64Array(HISTORY), rate: new Float32Array(HISTORY), n: 0 }
    this.last = { t: 0, pos: 0, rate: 1 }
  }

  /** Lazily create the graph: player -> gain -> analyser -> speakers. */
  ensureContext() {
    if (this.ctx) return this.ctx
    const Ctx = window.AudioContext || window.webkitAudioContext
    this.ctx = new Ctx({ latencyHint: 'interactive' })
    this.gain = this.ctx.createGain()
    this.analyser = this.ctx.createAnalyser()
    this.analyser.fftSize = 256
    this.analyser.smoothingTimeConstant = 0.82
    this.gain.connect(this.analyser)
    this.analyser.connect(this.ctx.destination)
    return this.ctx
  }

  async ensurePlayer() {
    const ctx = this.ensureContext()
    if (this.node) return this.node
    if (!this.playerReady) this.playerReady = ctx.audioWorklet.addModule(playerWorkletUrl)
    await this.playerReady
    if (this.node) return this.node
    this.node = new AudioWorkletNode(ctx, 'followsing-player', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    })
    this.node.connect(this.gain)
    this.node.port.onmessage = (e) => this.onWorklet(e.data)
    return this.node
  }

  onWorklet(m) {
    if (m.type === 'pos') {
      if (m.seq !== this.seq) return // stale: from before our last play/seek
      if (!m.playing) return
      this.last = { t: m.t, pos: m.pos, rate: m.rate }
      const h = this.hist
      const i = h.n % HISTORY
      h.t[i] = m.t
      h.pos[i] = m.pos
      h.rate[i] = m.rate
      h.n++
    } else if (m.type === 'ended') {
      if (!this.playing) return
      this.playing = false
      this.pausedAt = this._duration
      this.emit()
    }
  }

  subscribe(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit() {
    const snap = this.snapshot()
    this.listeners.forEach((fn) => fn(snap))
  }

  snapshot() {
    return { playing: this.playing, duration: this.duration, loaded: this.loaded }
  }

  get duration() {
    return this._duration
  }

  /**
   * Fetch + decode a file. `onProgress(0..1)` reports download progress.
   * A newer load() call cancels an older one still in flight.
   */
  async load(url, onProgress = () => {}) {
    const token = ++this.loadToken
    if (this.playing) this.pause()
    this.playing = false
    this.pausedAt = 0
    this.loaded = false
    this._duration = 0
    this.emit()

    const bytes = await fetchWithProgress(url, onProgress, () => token !== this.loadToken)
    if (!bytes) return false
    const ctx = this.ensureContext()
    const buffer = await ctx.decodeAudioData(bytes)
    if (token !== this.loadToken) return false
    const node = await this.ensurePlayer()
    if (token !== this.loadToken) return false
    // Hand the samples to the audio thread (copied once, then transferred).
    const channels = []
    for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) channels.push(buffer.getChannelData(c).slice())
    node.port.postMessage({ type: 'load', channels }, channels.map((c) => c.buffer))
    this._duration = buffer.duration
    this.loaded = true
    this.emit()
    return true
  }

  /** Song position of the sample being rendered right now. */
  get currentTime() {
    if (!this.loaded) return 0
    if (!this.playing) return this.pausedAt
    const { t, pos, rate } = this.last
    return clamp(pos + (this.ctx.currentTime - t) * rate, 0, this._duration)
  }

  /** Output latency: how far the speakers lag behind what we render. */
  get outputLatency() {
    if (!this.ctx) return 0
    return (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0)
  }

  /**
   * Position of the sample the listener is *hearing* right now. currentTime
   * runs ahead of the speakers by the output latency; visuals use this one.
   */
  get audibleTime() {
    if (!this.playing || !this.ctx) return this.currentTime
    return this.positionAt(this.ctx.currentTime - this.outputLatency, false)
  }

  /**
   * Song position that was being rendered at AudioContext time `when`
   * (pass heard=true for what was coming out of the speakers at `when`).
   */
  positionAt(when, heard = true) {
    if (!this.playing) return this.pausedAt
    if (heard) when -= this.outputLatency
    const h = this.hist
    // newest report at or before `when`
    for (let k = 0; k < Math.min(h.n, HISTORY); k++) {
      const i = (h.n - 1 - k) % HISTORY
      if (h.t[i] <= when) {
        return clamp(h.pos[i] + (when - h.t[i]) * h.rate[i], 0, this._duration)
      }
    }
    const { t, pos, rate } = this.last
    return clamp(pos + (when - t) * rate, 0, this._duration)
  }

  async play() {
    if (!this.loaded || this.playing) return
    const ctx = this.ensureContext()
    if (ctx.state !== 'running') await ctx.resume()
    let from = this.pausedAt
    if (from >= this._duration - 0.05) from = 0
    this.startAt(from)
    this.playing = true
    this.emit()
  }

  startAt(from) {
    this.seq++
    this.hist.n = 0
    this.last = { t: this.ctx.currentTime, pos: from, rate: this.rate }
    this.node.port.postMessage({ type: 'play', from, rate: this.rate, seq: this.seq })
  }

  pause() {
    if (!this.playing) return
    this.pausedAt = this.currentTime
    this.node.port.postMessage({ type: 'pause' })
    this.seq++ // ignore the fade-out reports
    this.playing = false
    this.emit()
  }

  toggle() {
    return this.playing ? this.pause() : this.play()
  }

  seek(seconds) {
    if (!this.loaded) return
    const t = clamp(seconds, 0, this._duration - 0.01)
    if (this.playing) {
      this.startAt(t)
    } else {
      this.pausedAt = t
    }
    this.emit()
  }

  /** Playback tempo (1 = as recorded). Glides on the audio thread. */
  setRate(rate, immediate = false) {
    this.rate = clamp(rate, 0.5, 2)
    this.node?.port.postMessage({ type: 'rate', rate: this.rate, immediate })
  }

  setVolume(v) {
    this.ensureContext()
    this.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02)
  }

  dispose() {
    this.loadToken++
    this.listeners.clear()
    if (this.ctx) this.ctx.close()
    this.ctx = null
    this.node = null
  }
}

function clamp(v, a, b) {
  return Math.max(a, Math.min(b, v))
}

async function fetchWithProgress(url, onProgress, cancelled) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Could not load audio (${res.status}) from ${url}`)
  const total = Number(res.headers.get('content-length')) || 0
  if (!res.body || !total) {
    const b = await res.arrayBuffer()
    if (cancelled()) return null
    onProgress(1)
    return b
  }
  const reader = res.body.getReader()
  const chunks = []
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (cancelled()) return null
    chunks.push(value)
    got += value.length
    onProgress(got / total)
  }
  const bytes = new Uint8Array(got)
  let at = 0
  for (const c of chunks) {
    bytes.set(c, at)
    at += c.length
  }
  onProgress(1)
  return bytes.buffer
}
