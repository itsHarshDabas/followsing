import { Fragment, forwardRef, memo, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import { gapCountdown, lineAt, wordProgress } from '../lib/timeline.js'

const SCROLL_LEAD = 0.45 // seconds: glide to the next line just before it starts
const ANCHOR = 0.38 // active line sits 38% down the viewport

/**
 * Renders every line once. After that, all per-frame work happens in
 * `update(t)`, called from the rAF loop, which touches the DOM directly
 * through refs: React never re-renders while a song plays.
 */
const Lyrics = forwardRef(function Lyrics({ song, onSeekLine }, ref) {
  const viewportRef = useRef(null)
  const listRef = useRef(null)
  const lineEls = useRef([])
  const wordEls = useRef([])
  const dotsRef = useRef(null)
  const st = useRef({ focus: -2, active: new Set(), progress: [], dotsIdx: -1 })

  // Reset per-song caches.
  useLayoutEffect(() => {
    st.current = {
      focus: -2,
      active: new Set(),
      progress: song.lines.map((l) => new Float32Array(l.words.length).fill(-1)),
      dotsIdx: -1,
    }
    lineEls.current.length = song.lines.length
  }, [song])

  // Re-centre when the viewport resizes (font loading, window resize).
  useLayoutEffect(() => {
    const ro = new ResizeObserver(() => {
      const s = st.current
      if (s.focus !== -2) scrollTo(Math.max(0, s.focus), false)
    })
    ro.observe(viewportRef.current)
    return () => ro.disconnect()
  }, [song])

  function scrollTo(i, animate = true) {
    const list = listRef.current
    const vp = viewportRef.current
    if (!list || !vp) return
    const el = lineEls.current[Math.max(0, i)]
    const y = el ? el.offsetTop + el.offsetHeight / 2 : 0
    const target = vp.clientHeight * ANCHOR - y
    list.style.transition = animate ? '' : 'none'
    list.style.transform = `translate3d(0, ${target.toFixed(1)}px, 0)`
    if (!animate) {
      // flush so the next change animates again
      void list.offsetHeight
      list.style.transition = ''
    }
  }

  function setWord(li, wi, p) {
    const prog = st.current.progress[li]
    if (!prog) return
    // skip DOM writes that wouldn't be visible
    if (Math.abs(prog[wi] - p) < 0.004 && p !== 0 && p !== 1) return
    if (prog[wi] === p) return
    prog[wi] = p
    const el = wordEls.current[li]?.[wi]
    if (el) el.style.setProperty('--p', p.toFixed(4))
  }

  function fillLine(li, p) {
    const n = song.lines[li]?.words.length || 0
    for (let wi = 0; wi < n; wi++) setWord(li, wi, p)
  }

  useImperativeHandle(ref, () => ({
    update(t) {
      const lines = song.lines
      const s = st.current
      if (!lines.length) return

      // 1. Which line the view is centred on (moves slightly ahead of time).
      const focus = lineAt(lines, t + SCROLL_LEAD)
      if (focus !== s.focus) {
        const jumped = Math.abs(focus - s.focus) > 1 || s.focus === -2
        if (jumped) {
          // seek or first frame: settle every line at once
          for (let i = 0; i < lines.length; i++) fillLine(i, lines[i].end <= t ? 1 : 0)
        }
        // before the first line, present line 0 as "up next"
        const shown = Math.max(0, focus)
        lineEls.current.forEach((el) => el?.classList.remove('is-focus'))
        lineEls.current[shown]?.classList.add('is-focus')
        s.focus = focus
        scrollTo(shown, !jumped)
        for (let i = 0; i < lines.length; i++) {
          const el = lineEls.current[i]
          if (!el) continue
          const d = i - shown
          el.dataset.dist = d < -2 ? 'far-past' : d > 3 ? 'far' : String(d)
        }
      }

      // 2. Word fill for lines that overlap t (normally one, sometimes two).
      const nowSet = new Set()
      const cur = lineAt(lines, t)
      for (let i = Math.max(0, cur - 1); i <= cur + 1 && i < lines.length; i++) {
        if (i < 0) continue
        const l = lines[i]
        if (t >= l.start - 0.05 && t <= l.end + 0.3) nowSet.add(i)
      }
      for (const i of s.active) {
        if (!nowSet.has(i)) {
          lineEls.current[i]?.classList.remove('is-singing')
          fillLine(i, lines[i].end <= t ? 1 : 0)
        }
      }
      for (const i of nowSet) {
        if (!s.active.has(i)) lineEls.current[i]?.classList.add('is-singing')
        const words = lines[i].words
        for (let wi = 0; wi < words.length; wi++) setWord(i, wi, wordProgress(words[wi], t))
      }
      s.active = nowSet

      // 3. Countdown dots before a line that follows a long gap.
      const dots = dotsRef.current
      const cd = gapCountdown(lines, t)
      if (dots) {
        if (cd) {
          if (s.dotsIdx !== cd.index) {
            const target = lineEls.current[cd.index]
            if (target) dots.style.top = `${target.offsetTop - 34}px`
            s.dotsIdx = cd.index
          }
          dots.classList.add('is-on')
          dots.style.setProperty('--c', Math.max(0, Math.min(1, 1 - cd.remaining / 3)).toFixed(3))
        } else if (s.dotsIdx !== -1) {
          dots.classList.remove('is-on')
          s.dotsIdx = -1
        }
      }
    },
  }))

  return (
    <div className="lyrics" ref={viewportRef} dir={song.rtl ? 'rtl' : 'ltr'} data-script={song.script || 'latin'}>
      <ol className="lyrics__list" ref={listRef}>
        <li className="lyrics__dots" ref={dotsRef} aria-hidden="true">
          <i />
          <i />
          <i />
        </li>
        {song.lines.map((line, li) => (
          <LyricLine
            key={li}
            line={line}
            lineRef={(el) => (lineEls.current[li] = el)}
            wordRef={(wi, el) => {
              if (!wordEls.current[li]) wordEls.current[li] = []
              wordEls.current[li][wi] = el
            }}
            onClick={() => onSeekLine(line)}
          />
        ))}
      </ol>
    </div>
  )
})

const LyricLine = memo(function LyricLine({ line, lineRef, wordRef, onClick }) {
  return (
    <li className="line" ref={lineRef} data-dist="far" onClick={onClick} title="Jump here">
      {line.words.map((w, wi) => (
        <Fragment key={wi}>
          {wi > 0 && ' '}
          <span className="word" ref={(el) => wordRef(wi, el)}>
            {w.text}
          </span>
        </Fragment>
      ))}
    </li>
  )
})

export default Lyrics
