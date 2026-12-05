/**
 * PlaybackEngine — owns the AudioContext and the instrumental.
 *
 * The audio clock is the single source of truth: position is derived from
 * `audioCtx.currentTime`, never from timers or React state. React only hears
 * about coarse changes (playing / paused / loaded) through `subscribe`.
 *
 * An AudioBufferSourceNode can only be started once, so play/seek create a
 * fresh node each time and remember where in the song it started:
 *
 *     position = ctx.currentTime - startedAtCtx          (while playing)
 *     position = pausedAt                                 (while paused)
 */
export class PlaybackEngine {
  constructor() {
    this.ctx = null
    this.buffer = null
    this.source = null
    this.gain = null
    this.analyser = null
    this.playing = false
    this.startedAtCtx = 0
    this.pausedAt = 0
    this.listeners = new Set()
    this.loadToken = 0
  }

  /** Lazily create the graph: source -> gain -> analyser -> speakers. */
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

  subscribe(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit() {
    const snap = this.snapshot()
    this.listeners.forEach((fn) => fn(snap))
  }

  snapshot() {
    return { playing: this.playing, duration: this.duration, loaded: !!this.buffer }
  }

  get duration() {
    return this.buffer ? this.buffer.duration : 0
  }

  /**
   * Fetch + decode a file. `onProgress(0..1)` reports download progress.
   * A newer load() call cancels an older one still in flight.
   */
  async load(url, onProgress = () => {}) {
    const token = ++this.loadToken
    this.stopSource()
    this.playing = false
    this.pausedAt = 0
    this.buffer = null
    this.emit()

    const res = await fetch(url)
    if (!res.ok) throw new Error(`Could not load audio (${res.status}) from ${url}`)
    const total = Number(res.headers.get('content-length')) || 0
    let bytes
    if (res.body && total) {
      const reader = res.body.getReader()
      const chunks = []
      let got = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (token !== this.loadToken) return false
        chunks.push(value)
        got += value.length
        onProgress(got / total)
      }
      bytes = new Uint8Array(got)
      let at = 0
      for (const c of chunks) {
        bytes.set(c, at)
        at += c.length
      }
      bytes = bytes.buffer
    } else {
      bytes = await res.arrayBuffer()
    }
    if (token !== this.loadToken) return false
    onProgress(1)
    const ctx = this.ensureContext()
    const buffer = await ctx.decodeAudioData(bytes)
    if (token !== this.loadToken) return false
    this.buffer = buffer
    this.emit()
    return true
  }

  /** Song position in seconds, straight from the audio hardware clock. */
  get currentTime() {
    if (!this.buffer) return 0
    if (!this.playing) return this.pausedAt
    return Math.max(0, Math.min(this.ctx.currentTime - this.startedAtCtx, this.duration))
  }

  /**
   * Position of the sample the listener is *hearing* right now. currentTime
   * runs ahead of the speakers by the output latency; visuals use this one.
   */
  get audibleTime() {
    if (!this.playing || !this.ctx) return this.currentTime
    const lat = (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0)
    return Math.max(0, this.currentTime - lat)
  }

  async play() {
    if (!this.buffer || this.playing) return
    const ctx = this.ensureContext()
    if (ctx.state !== 'running') await ctx.resume()
    let from = this.pausedAt
    if (from >= this.duration - 0.05) from = 0
    this.startSource(from)
    this.playing = true
    this.emit()
  }

  pause() {
    if (!this.playing) return
    this.pausedAt = this.currentTime
    this.stopSource()
    this.playing = false
    this.emit()
  }

  toggle() {
    return this.playing ? this.pause() : this.play()
  }

  seek(seconds) {
    if (!this.buffer) return
    const t = Math.max(0, Math.min(seconds, this.duration - 0.01))
    if (this.playing) {
      this.stopSource()
      this.startSource(t)
    } else {
      this.pausedAt = t
    }
    this.emit()
  }

  setVolume(v) {
    this.ensureContext()
    this.gain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02)
  }

  startSource(from) {
    const src = this.ctx.createBufferSource()
    src.buffer = this.buffer
    src.connect(this.gain)
    src.onended = () => {
      // Only a node that played to the end (not one we stopped) ends the song.
      if (this.source !== src) return
      this.source = null
      this.playing = false
      this.pausedAt = this.duration
      this.emit()
    }
    // Schedule a hair in the future so start time and clock agree exactly.
    const when = this.ctx.currentTime + 0.01
    src.start(when, from)
    this.startedAtCtx = when - from
    this.source = src
  }

  stopSource() {
    const src = this.source
    this.source = null
    if (src) {
      src.onended = null
      try {
        src.stop()
      } catch {
        /* already stopped */
      }
      src.disconnect()
    }
  }

  dispose() {
    this.loadToken++
    this.stopSource()
    this.listeners.clear()
    if (this.ctx) this.ctx.close()
    this.ctx = null
  }
}
