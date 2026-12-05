import { FollowController } from './dsp/controller.js'

/**
 * FollowSession — glue between the mic, the controller and the engine.
 *
 * Every mic frame goes to the controller together with the song position you
 * were *hearing* when you sang it; the controller's commands (tempo, wait,
 * come back in, jump) are applied to the engine. Anything you do yourself
 * (play, pause, seek) re-anchors the follower at the new spot.
 *
 * All of this runs in the mic port's message handler, outside React.
 */
export class FollowSession {
  constructor(engine, mic, guide) {
    this.engine = engine
    this.mic = mic
    this.guide = guide
    this.ctl = new FollowController(guide)
    this.applying = false
    this.enabled = true
    this.offFrame = mic.onFrame((f) => this.onFrame(f))
    this.offEngine = engine.subscribe(() => {
      if (!this.applying) this.ctl.reset(engine.currentTime)
    })
    this.ctl.reset(engine.currentTime)
  }

  setEnabled(on) {
    if (on === this.enabled) return
    this.enabled = on
    this.ctl.reset(this.engine.currentTime)
    if (!on) this.engine.setRate(1)
  }

  onFrame(frame) {
    if (!this.enabled) return
    const e = this.engine
    if (!e.loaded) return
    const waiting = this.ctl.mode === 'waiting'
    if (!e.playing && !waiting) return
    const music = { pos: e.positionAt(frame.t, true), rate: e.rate, playing: e.playing }
    const cmd = this.ctl.onFrame(frame, music)
    if (!cmd) return
    this.applying = true
    try {
      if (cmd.type === 'rate') e.setRate(cmd.rate)
      else if (cmd.type === 'wait') {
        e.pause()
        e.setRate(this.ctl.rate, true)
      } else if (cmd.type === 'resume') {
        e.seek(cmd.from)
        e.play()
      } else if (cmd.type === 'seek') e.seek(cmd.to)
    } finally {
      this.applying = false
    }
  }

  /** Coarse state for the UI. */
  status() {
    const c = this.ctl
    return {
      mode: c.mode,
      rate: this.engine.rate,
      transpose: c.follower.transpose,
      locked: c.follower.confidence > 0.35 && c.heard > 12,
    }
  }

  dispose() {
    this.offFrame()
    this.offEngine()
    this.engine.setRate(1)
  }
}
