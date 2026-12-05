import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react'

const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
const PAST = 4.5 // seconds of your voice shown left of "now"
const FUTURE = 1.8 // seconds of the guide melody shown right of "now"
const SPAN = 15 // semitones visible

export function noteName(midi) {
  const n = Math.round(midi)
  return `${NOTE_NAMES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1}`
}

/**
 * Live pitch trace + singing indicator.
 *
 * Draws on a canvas from the rAF loop (`update`), reading the mic's ring
 * buffer directly. If a `guide` is given (the song's own vocal melody), it is
 * drawn as a soft ribbon so you can see where the tune goes next.
 */
const VoicePanel = forwardRef(function VoicePanel({ mic, micState, onToggle, guide, follow, followOn, canFollow, onToggleFollow }, ref) {
  const canvasRef = useRef(null)
  const noteRef = useRef(null)
  const meterRef = useRef(null)
  const view = useRef({ center: 57, lastNote: '' })

  useLayoutEffect(() => {
    const c = canvasRef.current
    if (!c) return
    const fit = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      c.width = Math.round(c.clientWidth * dpr)
      c.height = Math.round(c.clientHeight * dpr)
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(c)
    return () => ro.disconnect()
  }, [micState.state])

  useImperativeHandle(ref, () => ({
    /** now: AudioContext time. songT: song position (for the guide ribbon). */
    update(now, songT, rate = 1) {
      const c = canvasRef.current
      if (!c || micState.state !== 'on') return
      const g = c.getContext('2d')
      const W = c.width
      const H = c.height
      const dpr = W / Math.max(1, c.clientWidth)
      const nowX = W * (guide ? 0.72 : 0.94)
      const pxPerSec = nowX / PAST
      const v = view.current
      const r = mic.ring
      const N = mic.constructor.HISTORY
      const head = r.head

      // Follow the voice vertically: centre on recent pitch, eased.
      let sum = 0
      let cnt = 0
      for (let k = 1; k <= Math.min(head, 100); k++) {
        const m = r.midi[(head - k) % N]
        if (m === m) {
          sum += m
          cnt++
        }
      }
      if (cnt > 8) v.center += (sum / cnt - v.center) * 0.04
      const y = (m) => H * 0.5 - ((m - v.center) / SPAN) * H

      g.clearRect(0, 0, W, H)

      // semitone grid: faint lines on C and G
      g.lineWidth = 1
      for (let m = Math.floor(v.center - SPAN / 2); m <= v.center + SPAN / 2; m++) {
        const pc = ((m % 12) + 12) % 12
        if (pc !== 0 && pc !== 7) continue
        g.strokeStyle = pc === 0 ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.035)'
        g.beginPath()
        g.moveTo(0, Math.round(y(m)) + 0.5)
        g.lineTo(W, Math.round(y(m)) + 0.5)
        g.stroke()
        if (pc === 0) {
          g.fillStyle = 'rgba(236,228,255,0.28)'
          g.font = `${10 * dpr}px Inter Variable, system-ui, sans-serif`
          g.fillText(noteName(m), 6 * dpr, y(m) - 3 * dpr)
        }
      }

      // guide melody (the original singer), drawn in song time around songT
      if (guide) {
        g.lineCap = 'round'
        g.lineJoin = 'round'
        g.lineWidth = 7 * dpr
        g.strokeStyle = 'rgba(168,139,255,0.22)'
        const from = songT - PAST * rate
        const to = songT + FUTURE * rate
        const i0 = Math.max(0, Math.floor(from / guide.hop))
        const i1 = Math.min(guide.midi.length - 1, Math.ceil(to / guide.hop))
        g.beginPath()
        let pen = false
        let prev = NaN
        for (let i = i0; i <= i1; i++) {
          let m = guide.midi[i]
          if (m !== m) {
            pen = false
            continue
          }
          // draw it in your octave when you sing an octave away
          m += guide.shift || 0
          const x = nowX + ((i * guide.hop - songT) / rate) * pxPerSec
          if (!pen || Math.abs(m - prev) > 3) g.moveTo(x, y(m))
          else g.lineTo(x, y(m))
          pen = true
          prev = m
        }
        g.stroke()
      }

      // your voice
      g.lineCap = 'round'
      g.lineJoin = 'round'
      g.lineWidth = 3 * dpr
      const grad = g.createLinearGradient(0, 0, nowX, 0)
      grad.addColorStop(0, 'rgba(110,200,255,0)')
      grad.addColorStop(0.45, 'rgba(176,140,255,0.8)')
      grad.addColorStop(1, 'rgba(255,122,198,1)')
      g.strokeStyle = grad
      g.shadowColor = 'rgba(255,122,198,0.7)'
      g.shadowBlur = 10 * dpr
      g.beginPath()
      let pen = false
      let prev = NaN
      let lastM = NaN
      for (let k = Math.min(head, N) - 1; k >= 0; k--) {
        const i = (head - 1 - k) % N
        const x = nowX - (now - r.t[i]) * pxPerSec
        if (x < -10) continue
        const m = r.midi[i]
        if (m !== m) {
          pen = false
          continue
        }
        if (!pen || Math.abs(m - prev) > 2.5) g.moveTo(x, y(m))
        else g.lineTo(x, y(m))
        pen = true
        prev = m
        if (k < 6) lastM = m
      }
      g.stroke()
      g.shadowBlur = 0

      // "now" marker
      g.fillStyle = 'rgba(255,255,255,0.10)'
      g.fillRect(Math.round(nowX), 0, Math.max(1, dpr), H)
      if (lastM === lastM && mic.singing) {
        g.fillStyle = '#fff'
        g.shadowColor = 'rgba(255,122,198,0.9)'
        g.shadowBlur = 14 * dpr
        g.beginPath()
        g.arc(nowX, y(lastM), 4.5 * dpr, 0, Math.PI * 2)
        g.fill()
        g.shadowBlur = 0
      }

      // note readout + level meter (DOM, only when they change)
      const label = lastM === lastM && mic.singing ? noteName(lastM) : '–'
      if (label !== v.lastNote && noteRef.current) {
        noteRef.current.textContent = label
        v.lastNote = label
      }
      meterRef.current?.style.setProperty('--lv', mic.level.toFixed(3))
    },
  }))

  const on = micState.state === 'on'
  const status =
    micState.state === 'starting'
      ? 'Starting mic…'
      : micState.state === 'error'
        ? 'Mic problem'
        : !on
          ? 'Mic off'
          : follow?.label || (micState.singing ? 'Singing' : 'Listening')

  return (
    <section className={`voice ${on ? 'is-on' : ''}`} aria-label="Your voice">
      <button
        className={`mic ${on ? 'is-on' : ''} ${micState.singing ? 'is-singing' : ''}`}
        onClick={onToggle}
        disabled={micState.state === 'starting'}
        aria-pressed={on}
        aria-label={on ? 'Turn microphone off' : 'Turn microphone on'}
        title={on ? 'Turn microphone off (M)' : 'Turn microphone on (M)'}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="9" y="3.5" width="6" height="11" rx="3" fill="currentColor" />
          <path d="M6 11.5a6 6 0 0 0 12 0M12 17.5V21" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" />
          {!on && <path d="M4.5 4.5l15 15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
        </svg>
        <span className="mic__ring" ref={meterRef} />
      </button>

      {on ? (
        <div className="voice__body">
          <div className="voice__head">
            <span className={`pill ${micState.singing ? 'is-singing' : ''} ${follow?.tone ? `pill--${follow.tone}` : ''}`} role="status">
              <i />
              {status}
            </span>
            {follow?.detail && <span className="voice__detail">{follow.detail}</span>}
            {canFollow && (
              <button
                className={`switch ${followOn ? 'is-on' : ''}`}
                onClick={onToggleFollow}
                aria-pressed={followOn}
                title="Music follows your pace (F)"
              >
                <span className="switch__knob" />
                Follow me
              </button>
            )}
            <span className={`voice__note ${canFollow ? '' : 'is-push'}`} ref={noteRef} aria-label="Current note">
              –
            </span>
          </div>
          <canvas className="voice__trace" ref={canvasRef} aria-hidden="true" />
        </div>
      ) : (
        <p className="voice__hint">
          {micState.state === 'error' ? (
            <span className="voice__err">{micState.error}</span>
          ) : (
            <>
              <strong>Sing along.</strong> Turn on your mic to see your pitch live. Wear headphones so the mic only hears you.
            </>
          )}
        </p>
      )}
    </section>
  )
})

export default VoicePanel
