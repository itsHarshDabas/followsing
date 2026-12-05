import micWorkletUrl from './mic.worklet.js?worker&url'
import { hzToMidi } from './dsp/pitch.js'

const HISTORY = 50 * 30 // 30 s of 20 ms frames

/**
 * MicInput — your voice in, pitch frames out.
 *
 * Runs the analysis in an AudioWorklet on the engine's AudioContext, so frame
 * times share the music's clock. Frames go into a fixed ring buffer that the
 * rAF loop reads; React only hears about coarse state (off / listening /
 * error) and the singing on/off flag through `subscribe`.
 */
export class MicInput {
  constructor() {
    this.state = 'off' // off | starting | on | error
    this.error = null
    this.singing = false
    this.level = 0 // smoothed 0..1 for meters
    this.ring = {
      t: new Float64Array(HISTORY),
      midi: new Float32Array(HISTORY), // NaN when unvoiced
      db: new Float32Array(HISTORY),
      head: 0, // total frames written
    }
    this.listeners = new Set()
    this.frameListeners = new Set()
    this.inputLatency = 0
  }

  subscribe(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /** Raw per-frame callback (used by the follower). Runs on the main thread. */
  onFrame(fn) {
    this.frameListeners.add(fn)
    return () => this.frameListeners.delete(fn)
  }

  snapshot() {
    return { state: this.state, error: this.error, singing: this.singing }
  }

  emit() {
    const s = this.snapshot()
    this.listeners.forEach((fn) => fn(s))
  }

  async start(ctx) {
    if (this.state === 'on' || this.state === 'starting') return
    this.state = 'starting'
    this.error = null
    this.emit()
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('This browser can’t use the microphone here. Open the page on http://localhost.')
      }
      // Raw voice: no echo cancelling / noise gating / auto gain, which all
      // bend pitch and loudness. Headphones keep the music out of the mic.
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      })
      if (ctx.state !== 'running') await ctx.resume()
      if (!MicInput.loaded.has(ctx)) {
        await ctx.audioWorklet.addModule(micWorkletUrl)
        MicInput.loaded.add(ctx)
      }
      this.ctx = ctx
      this.src = ctx.createMediaStreamSource(this.stream)
      this.node = new AudioWorkletNode(ctx, 'followsing-mic', { numberOfInputs: 1, numberOfOutputs: 1 })
      // keep the node pulled by the graph without making any sound
      this.sink = ctx.createGain()
      this.sink.gain.value = 0
      this.src.connect(this.node).connect(this.sink).connect(ctx.destination)
      this.node.port.onmessage = (e) => this.handle(e.data)
      const track = this.stream.getAudioTracks()[0]
      this.deviceLabel = track?.label || 'Microphone'
      track?.addEventListener('ended', () => this.stop('The microphone was disconnected.'))
      // Rough input latency: what the track reports, else a typical 20 ms.
      const set = track?.getSettings?.() || {}
      this.inputLatency = typeof set.latency === 'number' ? set.latency : 0.02
      this.state = 'on'
      this.emit()
    } catch (e) {
      this.cleanup()
      this.state = 'error'
      this.error =
        e?.name === 'NotAllowedError'
          ? 'Microphone permission was blocked. Allow it in the address bar, then try again.'
          : e?.name === 'NotFoundError'
            ? 'No microphone found.'
            : e?.message || String(e)
      this.emit()
    }
  }

  handle(m) {
    if (m.type !== 'frame') return
    const r = this.ring
    const i = r.head % HISTORY
    // Shift the timestamp back by the input latency: this is when you sang it.
    const t = m.t - this.inputLatency
    r.t[i] = t
    r.midi[i] = m.voiced ? hzToMidi(m.hz) : NaN
    r.db[i] = m.db
    r.head++
    const lv = Math.max(0, Math.min(1, (m.db + 60) / 50))
    this.level += (lv - this.level) * (lv > this.level ? 0.5 : 0.15)
    const frame = { t, midi: r.midi[i], db: m.db, voiced: m.voiced, singing: m.singing }
    this.frameListeners.forEach((fn) => fn(frame))
    if (m.singing !== this.singing) {
      this.singing = m.singing
      this.emit()
    }
  }

  /** Most recent frame index (or -1). */
  get latest() {
    return this.ring.head - 1
  }

  stop(error = null) {
    this.cleanup()
    this.state = error ? 'error' : 'off'
    this.error = error
    this.singing = false
    this.level = 0
    this.emit()
  }

  cleanup() {
    try {
      this.node?.port.postMessage({ type: 'stop' })
      this.src?.disconnect()
      this.node?.disconnect()
      this.sink?.disconnect()
    } catch {
      /* already gone */
    }
    this.stream?.getTracks().forEach((tr) => tr.stop())
    this.stream = this.src = this.node = this.sink = null
  }
}

MicInput.loaded = new WeakSet()
MicInput.HISTORY = HISTORY
