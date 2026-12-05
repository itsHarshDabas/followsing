import { forwardRef, useImperativeHandle, useRef } from 'react'
import { formatTime } from '../lib/timeline.js'

/** Play/pause, seek bar and clock. Time display is written via refs each frame. */
const Transport = forwardRef(function Transport({ engine, playing, duration, disabled }, ref) {
  const fillRef = useRef(null)
  const knobRef = useRef(null)
  const nowRef = useRef(null)
  const barRef = useRef(null)
  const lastSec = useRef(-1)
  const dragging = useRef(false)

  useImperativeHandle(ref, () => ({
    update(t) {
      if (dragging.current || !duration) return
      paint(t / duration)
      const sec = Math.floor(t)
      if (sec !== lastSec.current) {
        lastSec.current = sec
        if (nowRef.current) nowRef.current.textContent = formatTime(t)
        barRef.current?.setAttribute('aria-valuenow', String(sec))
      }
    },
  }))

  function paint(frac) {
    const f = Math.max(0, Math.min(1, frac))
    if (fillRef.current) fillRef.current.style.transform = `scaleX(${f})`
    if (knobRef.current) knobRef.current.style.left = `${f * 100}%`
  }

  function fracFromEvent(e) {
    const r = barRef.current.getBoundingClientRect()
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
  }

  function onPointerDown(e) {
    if (disabled || !duration) return
    dragging.current = true
    barRef.current.setPointerCapture(e.pointerId)
    barRef.current.classList.add('is-dragging')
    const f = fracFromEvent(e)
    paint(f)
    nowRef.current.textContent = formatTime(f * duration)
  }
  function onPointerMove(e) {
    if (!dragging.current) return
    const f = fracFromEvent(e)
    paint(f)
    nowRef.current.textContent = formatTime(f * duration)
  }
  function onPointerUp(e) {
    if (!dragging.current) return
    dragging.current = false
    barRef.current.classList.remove('is-dragging')
    engine.seek(fracFromEvent(e) * duration)
  }

  return (
    <div className="transport">
      <button
        className={`play ${playing ? 'is-playing' : ''}`}
        onClick={() => engine.toggle()}
        disabled={disabled}
        aria-label={playing ? 'Pause' : 'Play'}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          {playing ? (
            <g fill="currentColor">
              <rect x="6.5" y="5" width="4" height="14" rx="1.4" />
              <rect x="13.5" y="5" width="4" height="14" rx="1.4" />
            </g>
          ) : (
            <path fill="currentColor" d="M8 5.6v12.8c0 .9 1 1.4 1.7.9l9.4-6.4a1.1 1.1 0 0 0 0-1.8L9.7 4.7C9 4.2 8 4.7 8 5.6z" />
          )}
        </svg>
      </button>

      <span className="clock" ref={nowRef}>
        0:00
      </span>
      <div
        className="seek"
        ref={barRef}
        role="slider"
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Math.floor(duration)}
        aria-valuenow={0}
        tabIndex={-1}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className="seek__track">
          <div className="seek__fill" ref={fillRef} />
        </div>
        <div className="seek__knob" ref={knobRef} />
      </div>
      <span className="clock clock--total">{formatTime(duration)}</span>
    </div>
  )
})

export default Transport
