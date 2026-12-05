import { useEffect, useRef, useState } from 'react'

/** Lowercase ASCII slug that the dev API accepts as a song id. */
export function slugify(s) {
  const v = String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return v || `song-${Date.now().toString(36)}`
}

/** Pull [ti:] / [ar:] tags out of .lrc text and check it has timestamps. */
export function inspectLrc(text) {
  const tag = (k) => text.match(new RegExp(`^\\s*\\[${k}:([^\\]]*)\\]`, 'mi'))?.[1]?.trim() || ''
  const timed = (text.match(/^\s*(\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+.*\S/gm) || []).length
  return { title: tag('ti'), artist: tag('ar'), timed }
}

/**
 * Your song library: pick a song, add a new one (audio + .lrc you supply),
 * or remove one. Adding runs prep on this machine through the dev server.
 */
export default function Library({ open, onClose, songs, currentId, onPick, onChanged }) {
  const [api, setApi] = useState(null) // null = checking, false = unavailable, {python, ffmpeg}
  const [adding, setAdding] = useState(false)

  useEffect(() => {
    if (!open || api) return
    fetch('/api/status')
      .then((r) => (r.ok ? r.json() : false))
      .catch(() => false)
      .then(setApi)
  }, [open, api])

  useEffect(() => {
    if (!open) return
    const onKey = (e) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  async function remove(song) {
    if (!window.confirm(`Remove “${song.title}” from the library? Your own files in my-songs/ are kept.`)) return
    await fetch(`/api/songs/${encodeURIComponent(song.id)}`, { method: 'DELETE' })
    onChanged()
  }

  if (!open) return null
  const real = songs.filter((s) => s.id !== 'demo')

  return (
    <div className="lib" role="dialog" aria-modal="true" aria-label="Your songs" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="lib__panel">
        <header className="lib__head">
          <h2>Your songs</h2>
          <button className="lib__x" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        <ul className="lib__list">
          {real.length === 0 && <li className="lib__empty">No songs of your own yet. Add one below.</li>}
          {songs.map((s) => (
            <li key={s.id} className={`lib__item ${s.id === currentId ? 'is-current' : ''}`}>
              <button className="lib__song" onClick={() => onPick(s.id)}>
                <span className="lib__title">{s.title}</span>
                <span className="lib__artist">{s.id === 'demo' ? 'Demo' : s.artist}</span>
              </button>
              {api && s.id !== 'demo' && (
                <button className="lib__rm" onClick={() => remove(s)} aria-label={`Remove ${s.title}`} title="Remove">
                  ×
                </button>
              )}
            </li>
          ))}
        </ul>

        {api === false ? (
          <p className="lib__note">
            To add songs from here, run the page with <code>npm run dev</code>. You can always add one from the terminal with{' '}
            <code>python prep/prep.py</code> (see the README).
          </p>
        ) : adding ? (
          <AddSong
            api={api}
            onCancel={() => setAdding(false)}
            onDone={(id) => {
              setAdding(false)
              onChanged(id)
            }}
          />
        ) : (
          <button className="lib__add" onClick={() => setAdding(true)} disabled={!api}>
            + Add a song
          </button>
        )}
      </div>
    </div>
  )
}

function AddSong({ api, onCancel, onDone }) {
  const [audio, setAudio] = useState(null)
  const [lrcFile, setLrcFile] = useState(null)
  const [lrcText, setLrcText] = useState('')
  const [title, setTitle] = useState('')
  const [artist, setArtist] = useState('')
  const [phase, setPhase] = useState('form') // form | uploading | prepping | error
  const [error, setError] = useState(null)
  const [log, setLog] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const logRef = useRef(null)
  const titleFromFile = useRef(false)
  const cancelled = useRef(false)

  useEffect(() => {
    cancelled.current = false // (StrictMode mounts twice in dev)
    return () => {
      cancelled.current = true
    }
  }, [])
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [log])

  const info = inspectLrc(lrcText)

  async function pickLrc(file) {
    setLrcFile(file)
    if (!file) return
    const text = await file.text()
    const i = inspectLrc(text)
    setLrcText(text)
    if (i.title && (!title || titleFromFile.current)) {
      setTitle(i.title)
      titleFromFile.current = false
    }
    if (i.artist && !artist) setArtist(i.artist)
  }

  function pickAudio(file) {
    setAudio(file)
    if (file && !title) {
      setTitle(file.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' '))
      titleFromFile.current = true
    }
  }

  const timed = info.timed
  const ready = audio && timed > 0 && api?.python && api?.ffmpeg

  async function start(e) {
    e.preventDefault()
    if (!ready) return
    setError(null)
    setPhase('uploading')
    const job = slugify(title || audio.name)
    try {
      const up = async (file, name) => {
        const r = await fetch(`/api/upload?job=${job}&name=${encodeURIComponent(name)}`, { method: 'POST', body: file })
        if (!r.ok) throw new Error((await r.json()).error || 'upload failed')
      }
      const audioName = audio.name
      await up(audio, audioName)
      await up(new Blob([lrcText], { type: 'text/plain' }), 'lyrics.lrc')
      const r = await fetch('/api/prep', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ job, audio: audioName, lrc: 'lyrics.lrc', title, artist }),
      })
      if (!r.ok) throw new Error((await r.json()).error || 'could not start prep')
      setPhase('prepping')
      const t0 = Date.now()
      for (;;) {
        await new Promise((res) => setTimeout(res, 1000))
        if (cancelled.current) return
        setElapsed(Math.round((Date.now() - t0) / 1000))
        const s = await (await fetch(`/api/prep/${job}`)).json()
        setLog(s.log || '')
        if (s.state === 'done') return onDone(job)
        if (s.state === 'error') throw new Error('Prep stopped with an error. The log above says why.')
      }
    } catch (err) {
      setPhase('error')
      setError(err.message)
    }
  }

  if (phase === 'prepping' || phase === 'uploading' || (phase === 'error' && log)) {
    return (
      <div className="add">
        <p className="add__status">
          {phase === 'uploading' && 'Copying your files…'}
          {phase === 'prepping' && (
            <>
              Preparing <strong>{title}</strong>: separating the vocals and aligning your lyrics. This takes a few minutes on a laptop.{' '}
              <span className="add__time">{fmt(elapsed)}</span>
            </>
          )}
          {phase === 'error' && <span className="add__err">{error}</span>}
        </p>
        {log && (
          <pre className="add__log" ref={logRef}>
            {log}
          </pre>
        )}
        {phase === 'error' && (
          <div className="add__row">
            <button className="btn" onClick={() => setPhase('form')}>
              Back
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <form className="add" onSubmit={start}>
      <p className="add__intro">
        Use a song you own and its synced lyrics (<code>.lrc</code>). Everything stays on this computer: the files are copied to{' '}
        <code>my-songs/</code> and prep runs here.
      </p>

      <label className="field">
        <span>Audio</span>
        <input type="file" accept="audio/*,.mp3,.wav,.flac,.m4a,.ogg,.opus" onChange={(e) => pickAudio(e.target.files[0] || null)} />
      </label>

      <label className="field">
        <span>Lyrics (.lrc)</span>
        <input type="file" accept=".lrc,.txt,text/plain" onChange={(e) => pickLrc(e.target.files[0] || null)} />
      </label>
      {!lrcFile && (
        <label className="field field--wide">
          <span>…or paste them</span>
          <textarea
            rows={5}
            placeholder={'[00:12.40]First line\n[00:17.85]Second line'}
            value={lrcText}
            onChange={(e) => {
              setLrcText(e.target.value)
              const i = inspectLrc(e.target.value)
              if (i.title && (!title || titleFromFile.current)) setTitle(i.title)
              if (i.artist && !artist) setArtist(i.artist)
            }}
            spellCheck={false}
          />
        </label>
      )}
      {lrcText && (
        <p className={`add__hint ${timed ? '' : 'add__err'}`}>
          {timed
            ? `${timed} timed lines found${info.title ? ` · “${info.title}”` : ''}.`
            : 'No timestamps found. Each line needs a time like [00:12.40] in front of it.'}
        </p>
      )}

      <div className="add__row">
        <label className="field">
          <span>Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Arz Kiya Hai" />
        </label>
        <label className="field">
          <span>Artist</span>
          <input value={artist} onChange={(e) => setArtist(e.target.value)} placeholder="Anuv Jain" />
        </label>
      </div>

      {api && !api.python && <p className="add__err">Python wasn’t found. Set up the .venv as in the README, then restart npm run dev.</p>}
      {api && !api.ffmpeg && <p className="add__err">ffmpeg wasn’t found. Install it (see the README), then restart npm run dev.</p>}
      {error && <p className="add__err">{error}</p>}

      <div className="add__row add__row--end">
        <button type="button" className="btn btn--ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn--go" disabled={!ready}>
          Prepare song
        </button>
      </div>
    </form>
  )
}

function fmt(s) {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
