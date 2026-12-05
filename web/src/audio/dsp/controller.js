// Follow controller: turns "where the singer is" into "what the music does".
//
// Each mic frame (20 ms) it:
//  * feeds your pitch to the Follower (or lets it coast while you breathe);
//  * compares your position with the music's: if you're ahead the music
//    speeds up, if you're behind it slows down (a PI controller, so it also
//    learns your overall pace), clamped to 0.7x - 1.4x and smoothed;
//  * pauses the music when the song expects singing and you've been silent
//    for a moment, and brings it back in with you when you start again,
//    from the start of the line you're singing;
//  * jumps if you're far away for a while (you skipped or repeated a line).
//
// Pure: it returns commands, the app applies them to the engine.

import { Follower, phraseStart, voicedFraction } from './follower.js'

export const FOLLOW = {
  kp: 0.35, // rate change per second of lead
  ki: 0.06, // how fast it learns your pace
  minRate: 0.7,
  maxRate: 1.4,
  waitAfter: 0.7, // seconds of silence where the song expects voice before waiting
  bigLead: 1.3, // seconds apart that counts as "lost": jump instead of chasing
  bigLeadFor: 0.6, // ...for this long
  entryDelay: 0.08, // how late we notice you started (gate attack + mic)
}

export class FollowController {
  constructor(guide, opts = {}) {
    this.guide = guide
    this.o = { ...FOLLOW, ...opts }
    this.follower = new Follower(guide)
    this.reset(0)
  }

  /** Music was started / moved by the user to `pos`. */
  reset(pos) {
    this.follower.reset(pos, 0.5)
    this.mode = 'following'
    this.now = 0
    this.lastVoiced = -Infinity
    this.expectSince = Infinity
    this.sinceResume = 0
    this.heard = 0 // voiced frames since the last reset/resume
    this.lead = 0
    this.integ = 0
    this.bigFor = 0
    this.rate = 1
    this.sent = 1
    this.pausedAt = null
  }

  /**
   * @param frame  { midi (NaN if none), singing }
   * @param music  { pos: song seconds heard when this frame was sung, rate, playing }
   * @param dt     seconds per frame
   * @returns a command for the engine, or null:
   *   { type: 'rate', rate } | { type: 'wait' } | { type: 'resume', from } | { type: 'seek', to }
   */
  onFrame(frame, music, dt = this.guide.hop) {
    const o = this.o
    this.now += dt
    const voiced = frame.midi === frame.midi

    if (this.mode === 'waiting') {
      if (!frame.singing) return null
      // You're back. Most people restart the line: come in from its start,
      // but keep "carry on from where we stopped" in mind too.
      const stop = this.pausedAt
      const ps = phraseStart(this.guide, stop)
      const from = (stop - ps < 4 ? ps : stop) + o.entryDelay
      this.follower.resetMixture([
        { sec: from, spread: 0.3, weight: 0.7 },
        { sec: stop, spread: 0.3, weight: 0.3 },
      ])
      this.mode = 'following'
      this.lastVoiced = this.now
      this.expectSince = Infinity
      this.sinceResume = 0
      this.heard = 0
      this.lead = 0
      this.bigFor = 0
      return { type: 'resume', from }
    }
    if (!music.playing) return null
    this.sinceResume += dt

    if (voiced) {
      this.follower.step(frame.midi, music.rate)
      this.lastVoiced = this.now
      this.heard++
    } else {
      this.follower.coast(music.rate)
    }
    const f = this.follower
    const silentFor = this.now - this.lastVoiced

    // --- tempo
    if (silentFor < 0.25 && this.heard > 12 && f.confidence > 0.3) {
      const lead = f.pos - music.pos
      this.lead += (lead - this.lead) * 0.12
      if (Math.abs(this.lead) > o.bigLead) {
        this.bigFor += dt
        if (this.bigFor > o.bigLeadFor && f.confidence > 0.45) {
          this.bigFor = 0
          this.lead = 0
          this.sinceResume = 0
          return { type: 'seek', to: f.pos }
        }
      } else this.bigFor = 0
      this.integ = clamp(this.integ + o.ki * this.lead * dt, -0.25, 0.3)
      this.rate = clamp(1 + this.integ + o.kp * clamp(this.lead, -0.8, 0.8), o.minRate, o.maxRate)
    } else {
      this.lead *= 0.98
      if (silentFor > 3) this.integ *= 0.995 // long instrumental: drift back to the record
      this.rate = clamp(1 + this.integ, o.minRate, o.maxRate)
    }

    // --- waiting for you
    const expect = voicedFraction(this.guide, music.pos - 0.2, music.pos + 0.3) > 0.6
    if (!expect) this.expectSince = Infinity
    else if (this.expectSince === Infinity) this.expectSince = this.now
    const quietSince = Math.max(this.lastVoiced, this.expectSince)
    if (expect && this.now - quietSince > o.waitAfter && this.sinceResume > 1) {
      this.mode = 'waiting'
      this.pausedAt = music.pos
      this.integ *= 0.5
      this.rate = 1 + this.integ
      return { type: 'wait' }
    }

    if (Math.abs(this.rate - this.sent) > 0.004) {
      this.sent = this.rate
      return { type: 'rate', rate: this.rate }
    }
    return null
  }
}

function clamp(v, a, b) {
  return Math.max(a, Math.min(b, v))
}
