import { useCallback, useEffect, useRef, useState } from 'react'
import { PlaybackEngine } from './audio/engine.js'
import { normaliseSong } from './lib/timeline.js'
import Lyrics from './components/Lyrics.jsx'
import Transport from './components/Transport.jsx'
import Visualizer from './components/Visualizer.jsx'
import VoicePanel from './components/VoicePanel.jsx'
import Library from './components/Library.jsx'
import { MicInput } from './audio/mic.js'
import { loadGuide } from './audio/guide.js'
import { FollowSession } from './audio/follow.js'

const SONGS = `${import.meta.env.BASE_URL}songs`

function songIdFromHash() {
  return decodeURIComponent(window.location.hash.replace(/^#\/?/, '')) || null
}

export default function App() {
  // One engine for the app's lifetime; it lives outside React state.
  const engineRef = useRef(null)
  if (!engineRef.current) engineRef.current = new PlaybackEngine()
  const engine = engineRef.current
  const micRef = useRef(null)
  if (!micRef.current) micRef.current = new MicInput()
  const mic = micRef.current
  // handy for poking at the audio from the console while developing
  if (import.meta.env.DEV) window.__followsing = { engine, mic }

  const [songs, setSongs] = useState([])
  const [songId, setSongId] = useState(songIdFromHash)
  const [song, setSong] = useState(null)
  const [status, setStatus] = useState({ phase: 'idle', progress: 0, error: null })
  const [transport, setTransport] = useState(engine.snapshot())
  const [micState, setMicState] = useState(mic.snapshot())
  const [guide, setGuide] = useState(null) // the original singer's melody
  const [guideStatus, setGuideStatus] = useState('none') // none | loading | ready | missing | error
  const [followOn, setFollowOn] = useState(true)
  const [follow, setFollow] = useState(null) // coarse follow status for the UI
  const sessionRef = useRef(null)
  const [libOpen, setLibOpen] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  const lyricsRef = useRef(null)
  const transportRef = useRef(null)
  const vizRef = useRef(null)
  const voiceRef = useRef(null)
  const ambientRef = useRef(null)

  // Coarse engine state (playing/paused/loaded) is the only audio state in React.
  useEffect(() => engine.subscribe(setTransport), [engine])
  useEffect(() => mic.subscribe(setMicState), [mic])
  useEffect(
    () => () => {
      mic.stop()
      engine.dispose()
    },
    [engine, mic],
  )

  const toggleMic = useCallback(() => {
    if (mic.state === 'on') mic.stop()
    else mic.start(engine.ensureContext())
  }, [mic, engine])

  // Song list (index.json is written by prep.py; without it, fall back to the demo)
  const refreshSongs = useCallback(
    () =>
      fetch(`${SONGS}/index.json`, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
        .then((d) => setSongs(d?.songs?.length ? d.songs : [{ id: 'demo', title: 'FollowSing Demo' }])),
    [],
  )
  useEffect(() => {
    refreshSongs()
    const onHash = () => setSongId(songIdFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [refreshSongs])

  // Default to the first real song, else the demo.
  useEffect(() => {
    if (!songId && songs.length) setSongId(songs[0].id)
  }, [songs, songId])

  // Load song.json + instrumental
  useEffect(() => {
    if (!songId) return
    let cancelled = false
    setSong(null)
    setGuide(null)
    setGuideStatus('none')
    setStatus({ phase: 'loading', progress: 0, error: null })
    ;(async () => {
      try {
        const res = await fetch(`${SONGS}/${encodeURIComponent(songId)}/song.json`)
        if (!res.ok) throw new Error(`No song.json for “${songId}”. Did prep.py finish?`)
        const data = normaliseSong(await res.json())
        if (cancelled) return
        setSong(data)
        document.title = `${data.title} · FollowSing`
        const ok = await engine.load(`${SONGS}/${encodeURIComponent(songId)}/${data.audio}`, (p) => {
          if (!cancelled) setStatus((s) => (Math.abs(s.progress - p) > 0.02 || p === 1 ? { ...s, progress: p } : s))
        })
        if (!cancelled && ok) setStatus({ phase: 'ready', progress: 1, error: null })
        // Then the vocal stem -> guide melody, in the background.
        if (cancelled || !ok) return
        setGuideStatus('loading')
        try {
          const g = await loadGuide(`${SONGS}/${encodeURIComponent(songId)}/${data.vocals || 'vocals.wav'}`)
          if (cancelled) return
          if (g && g.voicedRatio > 0.02) {
            setGuide(g)
            setGuideStatus('ready')
          } else setGuideStatus('missing')
        } catch (e) {
          console.warn('guide analysis failed', e)
          if (!cancelled) setGuideStatus('error')
        }
      } catch (e) {
        if (!cancelled) setStatus({ phase: 'error', progress: 0, error: e.message })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [songId, engine, reloadKey])

  // Follow mode: live whenever the mic is on and we know the song's melody.
  const micOn = micState.state === 'on'
  useEffect(() => {
    if (!micOn || !guide) return
    const s = new FollowSession(engine, mic, guide)
    sessionRef.current = s
    return () => {
      s.dispose()
      sessionRef.current = null
      setFollow(null)
    }
  }, [micOn, guide, engine, mic])

  useEffect(() => {
    sessionRef.current?.setEnabled(followOn)
  }, [followOn, micOn, guide])

  // Poll the coarse follow state a few times a second (React only re-renders on change).
  useEffect(() => {
    if (!micOn || !guide) return
    const id = setInterval(() => {
      const s = sessionRef.current
      if (!s) return
      const st = s.status()
      const next = { mode: st.mode, rate: Math.round(st.rate * 20) / 20, transpose: st.transpose, locked: st.locked }
      setFollow((prev) =>
        prev && prev.mode === next.mode && prev.rate === next.rate && prev.transpose === next.transpose && prev.locked === next.locked
          ? prev
          : next,
      )
    }, 200)
    return () => clearInterval(id)
  }, [micOn, guide])

  // Draw the guide in your octave.
  useEffect(() => {
    if (!guide) return
    const id = setInterval(() => {
      const r = mic.ring
      let sum = 0
      let n = 0
      for (let k = 1; k <= Math.min(r.head, 500); k++) {
        const m = r.midi[(r.head - k) % MicInput.HISTORY]
        if (m === m) {
          sum += m
          n++
        }
      }
      const tr = sessionRef.current?.ctl.follower.transpose || 0
      if (n > 50) guide.shift = tr + 12 * Math.round((sum / n - tr - guide.meanMidi) / 12)
    }, 1000)
    return () => clearInterval(id)
  }, [guide, mic])

  // The render loop: one rAF drives lyrics, clock and visualizer from the audio clock.
  useEffect(() => {
    if (!song) return
    let id
    const tick = () => {
      const t = engine.audibleTime
      lyricsRef.current?.update(t)
      transportRef.current?.update(t)
      vizRef.current?.update()
      if (engine.ctx) voiceRef.current?.update(engine.ctx.currentTime, t, engine.rate)
      id = requestAnimationFrame(tick)
    }
    id = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(id)
  }, [song, engine])

  // Keyboard: space = play/pause, ←/→ = ±5s, ↑/↓ = previous/next line
  useEffect(() => {
    const onKey = (e) => {
      if (e.target.closest('input, select, textarea, [role=dialog]')) return
      if (e.key === 'm' || e.key === 'M') {
        toggleMic()
        return
      }
      if (e.key === 'l' || e.key === 'L') {
        setLibOpen(true)
        return
      }
      if (e.key === 'f' || e.key === 'F') {
        setFollowOn((v) => !v)
        return
      }
      if (!song) return
      const t = engine.currentTime
      if (e.code === 'Space') {
        e.preventDefault()
        engine.toggle()
      } else if (e.key === 'ArrowRight') {
        engine.seek(t + 5)
      } else if (e.key === 'ArrowLeft') {
        engine.seek(t - 5)
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const lines = song.lines
        const dir = e.key === 'ArrowDown' ? 1 : -1
        let i = lines.findIndex((l) => l.start > t + 0.1)
        if (i === -1) i = lines.length
        const target = dir > 0 ? lines[i] : lines[Math.max(0, i - 2)]
        if (target) engine.seek(target.start - 0.4)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [song, engine, toggleMic])

  const onSeekLine = useCallback((line) => engine.seek(Math.max(0, line.start - 0.4)), [engine])

  const ready = status.phase === 'ready'
  const alignment = song?.alignment?.method

  return (
    <div className="app">
      <div className="ambient" ref={ambientRef} aria-hidden="true">
        <span className="orb orb--a" />
        <span className="orb orb--b" />
        <span className="orb orb--c" />
      </div>
      <div className="grain" aria-hidden="true" />

      <header className="top">
        <a className="brand" href="#">
          <span className="brand__mark" />
          <span>
            Follow<em>Sing</em>
          </span>
        </a>
        <button className="songs-btn" onClick={() => setLibOpen(true)} title="Your songs (L)">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M9 18V6l11-2v12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
            <circle cx="6.5" cy="18" r="2.5" fill="currentColor" />
            <circle cx="17.5" cy="16" r="2.5" fill="currentColor" />
          </svg>
          <span>{song ? song.title : 'Songs'}</span>
        </button>
      </header>

      <main className="stage">
        {song && (
          <div className="meta">
            <h1 className="title">{song.title}</h1>
            <p className="artist">
              {song.artist}
              {alignment && (
                <span className={`badge badge--${alignment}`} title={alignmentHelp(alignment)}>
                  {alignment === 'whisperx' ? 'word-synced' : alignment === 'lrc-words' ? 'lrc words' : 'line-synced'}
                </span>
              )}
            </p>
          </div>
        )}

        {song && <Lyrics ref={lyricsRef} song={song} onSeekLine={onSeekLine} />}

        {status.phase === 'loading' && (
          <div className="loader" role="status">
            <div className="loader__ring" style={{ '--p': status.progress }} />
            <span>Loading instrumental… {Math.round(status.progress * 100)}%</span>
          </div>
        )}
        {status.phase === 'error' && (
          <div className="notice">
            <strong>Couldn’t load this song.</strong>
            <span>{status.error}</span>
          </div>
        )}
        {status.phase === 'idle' && !songs.length && (
          <div className="notice">
            <strong>No songs yet.</strong>
            <span>
              Press <kbd>L</kbd> to add one, or run <code>python prep/prep.py --audio song.mp3 --lrc song.lrc</code>.
            </span>
          </div>
        )}
      </main>

      <Library
        open={libOpen}
        onClose={() => setLibOpen(false)}
        songs={songs}
        currentId={songId}
        onPick={(id) => {
          setLibOpen(false)
          window.location.hash = `/${id}`
        }}
        onChanged={async (id) => {
          await refreshSongs()
          if (id) {
            setLibOpen(false)
            if (id === songId) setReloadKey((k) => k + 1)
            else window.location.hash = `/${id}`
          }
        }}
      />

      <footer className="dock">
        <Visualizer ref={vizRef} engine={engine} ambientRef={ambientRef} />
        <VoicePanel
          ref={voiceRef}
          mic={mic}
          micState={micState}
          onToggle={toggleMic}
          guide={guide}
          follow={followView(guideStatus, followOn, follow, micState)}
          followOn={followOn}
          canFollow={guideStatus === 'ready'}
          onToggleFollow={() => setFollowOn((v) => !v)}
        />
        <Transport
          ref={transportRef}
          engine={engine}
          playing={transport.playing}
          duration={transport.duration}
          disabled={!ready}
        />
        <p className="hints">
          <kbd>Space</kbd> play · <kbd>←</kbd>
          <kbd>→</kbd> 5s · <kbd>↑</kbd>
          <kbd>↓</kbd> line · <kbd>M</kbd> mic · <kbd>F</kbd> follow · <kbd>L</kbd> songs · click a line to jump
        </p>
      </footer>
    </div>
  )
}

function alignmentHelp(m) {
  if (m === 'whisperx') return 'Word timings aligned to the vocal stem with WhisperX'
  if (m === 'lrc-words') return 'Word timings from the .lrc file'
  return 'Line timings from the .lrc; word timings are estimated'
}

/** What the voice panel says about follow mode. */
function followView(guideStatus, followOn, f, mic) {
  if (guideStatus === 'loading') return { detail: 'Learning the melody…' }
  if (guideStatus === 'missing' || guideStatus === 'error')
    return { detail: 'No vocal stem for this song, so the music can’t follow yet. Re-run prep (see README).' }
  if (guideStatus !== 'ready') return null
  if (!followOn) return { detail: 'Follow is off: the music keeps its own time' }
  if (!f) return null
  if (f.mode === 'waiting') return { label: 'Waiting for you', tone: 'wait', detail: 'Start the line and the music comes back in' }
  const bits = []
  if (Math.abs(f.rate - 1) >= 0.05) bits.push(`tempo ${f.rate.toFixed(2)}×`)
  if (f.transpose) bits.push(`key ${f.transpose > 0 ? '+' : ''}${f.transpose}`)
  const label = mic.singing ? (f.locked ? 'Following you' : 'Finding you…') : null
  return { label, detail: bits.join(' · ') || (f.locked ? 'in time' : '') }
}
