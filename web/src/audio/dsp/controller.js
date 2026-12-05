// Follow controller: turns "where the singer is" into "what the music does".
//
// Each mic frame (20 ms) it:
//  * feeds your pitch to the Follower (or lets it coast while you breathe);
//  * compares your position with the music's: if you're ahead the music
//    speeds up, if you're behind it slows down (a PI controller, so it also
//    learns your overall pace), clamped to 0.7x - 1.4x and smoothed;
//  * pauses the music when the song expects singing and you've been silent
//    for longer than a breath, and brings it back in when you start again
//    (from the line start only if you'd barely begun it);
//  * jumps if you're far away for a while (you skipped or repeated a line).
//
// Pure: it returns commands, the app applies them to the engine.

import { Follower, phraseStart, voicedFraction } from './follower.js'

export const FOLLOW = {
  kp: 0.6, // rate change per second of lead
  ki: 0.2, // how fast it learns your pace
  smooth: 0.25, // lead smoothing per frame (higher = reacts faster)
  minRate: 0.6,
  maxRate: 1.5,
  waitAfter: 1.6, // seconds of silence where the song expects voice before waiting (longer than a breath)
  restartWithin: 2, // stopped within this many seconds of a line's start: come back in from the line start
  aheadJump: 1.3, // you're this far ahead for `aheadFor`: jump forward
  aheadFor: 0.6,
  behindJump: 2.5, // you're this far behind for `behindFor`: jump back (rare, needs high confidence)
  behindFor: 1.2,
  jumpCooldown: 5, // seconds after a jump/resume before another jump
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
    this.lastSungPos = null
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
      // If you never really got into the line, come in from its start;
      // otherwise carry on from where we stopped (no replaying the line).
      const stop = this.pausedAt
      const ps = phraseStart(this.guide, stop)
      const restart = stop - ps < o.restartWithin
      const from = (restart ? ps : Math.max(ps, stop - 0.15)) + o.entryDelay
      this.follower.resetMixture([
        { sec: from, spread: 0.3, weight: 0.75 },
        { sec: restart ? stop : ps + o.entryDelay, spread: 0.3, weight: 0.25 },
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
      this.lastSungPos = this.heard > 12 && this.follower.confidence > 0.3 ? this.follower.pos : music.pos
      this.heard++
    } else {
      this.follower.coast(music.rate)
    }
    const f = this.follower
    const silentFor = this.now - this.lastVoiced

    // --- tempo
    if (silentFor < 0.25 && this.heard > 12 && f.confidence > 0.3) {
      const lead = f.pos - music.pos
      this.lead += (lead - this.lead) * o.smooth
      // Far apart for a while: jump rather than chase. Jumping *back* replays
      // lyrics, so it needs a bigger gap, more time and more certainty.
      const ahead = this.lead > o.aheadJump
      const behind = this.lead < -o.behindJump
      if ((ahead || behind) && this.sinceResume > o.jumpCooldown) {
        this.bigFor += dt
        const need = ahead ? o.aheadFor : o.behindFor
        const sure = f.confidence > (ahead ? 0.45 : 0.65)
        if (this.bigFor > need && sure) {
          this.bigFor = 0
          this.lead = 0
          this.sinceResume = 0
          return { type: 'seek', to: f.pos }
        }
      } else this.bigFor = 0
      this.integ = clamp(this.integ + o.ki * this.lead * dt, -0.25, 0.3)
      this.rate = clamp(1 + this.integ + o.kp * clamp(this.lead, -0.7, 0.7), o.minRate, o.maxRate)
    } else {
      this.lead *= 0.98
      if (silentFor > 3) this.integ *= 0.995 // long instrumental: drift back to the record
      this.rate = clamp(1 + this.integ, o.minRate, o.maxRate)
    }

    // --- waiting for you
    const expect = voicedFraction(this.guide, music.pos - 0.6, music.pos + 0.3) > 0.55
    if (!expect) this.expectSince = Infinity
    else if (this.expectSince === Infinity) this.expectSince = this.now
    const quietSince = Math.max(this.lastVoiced, this.expectSince)
    if (expect && this.now - quietSince > o.waitAfter && this.sinceResume > 1) {
      this.mode = 'waiting'
      // remember where *you* stopped, not where the music got to while waiting
      // (if you sang part of this line; otherwise where the music is)
      const sung = this.lastSungPos
      const sameLine = sung != null && sung <= music.pos && phraseStart(this.guide, sung) === phraseStart(this.guide, music.pos)
      this.pausedAt = sameLine ? sung : music.pos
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
