// Dev-server API for adding your own songs from the page.
//
// Only active under `npm run dev` (Vite's dev server, which listens on
// localhost). Files you pick are saved to `my-songs/` in the repo (git
// ignores it) and `prep/prep.py` runs on your machine, exactly as if you had
// typed the command. Nothing is uploaded anywhere else.
//
//   POST /api/upload?job=<id>&name=<file>   raw file body -> my-songs/<id>/<file>
//   POST /api/prep                          { job, audio, lrc, title, artist } -> starts prep
//   GET  /api/prep/<job>                    { state: running|done|error, log, songId }
//   GET  /api/status                        { python, ffmpeg }
//   DELETE /api/songs/<id>                  removes web/public/songs/<id> (not your files in my-songs)

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const MAX_UPLOAD = 600 * 1024 * 1024
const AUDIO_EXT = /\.(mp3|wav|flac|m4a|aac|ogg|opus|webm|mp4)$/i

export function songApi({ root }) {
  const mySongs = path.join(root, 'my-songs')
  const songsDir = path.join(root, 'web', 'public', 'songs')
  const prepPy = path.join(root, 'prep', 'prep.py')
  const jobs = new Map()

  return {
    name: 'followsing-song-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith('/api/')) return next()
        try {
          await handle(req, res)
        } catch (e) {
          send(res, 500, { error: e.message || String(e) })
        }
      })
    },
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean) // ['api', ...]

    if (req.method === 'GET' && parts[1] === 'status') {
      const py = findPython()
      return send(res, 200, { python: py?.cmd || null, ffmpeg: hasCmd('ffmpeg', ['-version']) })
    }

    if (req.method === 'POST' && parts[1] === 'upload') {
      const job = safeId(url.searchParams.get('job'))
      const name = safeName(url.searchParams.get('name'))
      if (!job || !name) return send(res, 400, { error: 'bad job or file name' })
      const dir = path.join(mySongs, job)
      fs.mkdirSync(dir, { recursive: true })
      const dest = path.join(dir, name)
      await saveBody(req, dest)
      return send(res, 200, { path: path.relative(root, dest) })
    }

    if (req.method === 'POST' && parts[1] === 'prep' && !parts[2]) {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}')
      const job = safeId(body.job)
      const audio = safeName(body.audio)
      const lrc = safeName(body.lrc)
      if (!job || !audio || !lrc) return send(res, 400, { error: 'job, audio and lrc are required' })
      if (!AUDIO_EXT.test(audio)) return send(res, 400, { error: 'that doesn’t look like an audio file' })
      const dir = path.join(mySongs, job)
      for (const f of [audio, lrc]) {
        if (!fs.existsSync(path.join(dir, f))) return send(res, 400, { error: `${f} was not uploaded` })
      }
      const py = findPython()
      if (!py) {
        return send(res, 400, {
          error: 'Python with the prep requirements was not found. Create the .venv as in the README, or set FOLLOWSING_PYTHON.',
        })
      }
      const args = [prepPy, '--audio', path.join(dir, audio), '--lrc', path.join(dir, lrc), '--id', job]
      if (body.title) args.push('--title', String(body.title).slice(0, 200))
      if (body.artist) args.push('--artist', String(body.artist).slice(0, 200))
      if (body.offset) args.push('--offset', String(Number(body.offset) || 0))
      // extra prep flags for testing, e.g. FOLLOWSING_PREP_EXTRA="--no-separate --align lrc"
      if (process.env.FOLLOWSING_PREP_EXTRA) args.push(...process.env.FOLLOWSING_PREP_EXTRA.split(/\s+/).filter(Boolean))
      const state = { state: 'running', log: '', songId: job, started: Date.now() }
      jobs.set(job, state)
      const child = spawn(py.cmd, [...py.args, ...args], {
        cwd: root,
        env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', NO_COLOR: '1' },
      })
      const onData = (d) => {
        state.log += stripAnsi(d.toString())
        if (state.log.length > 200_000) state.log = state.log.slice(-150_000)
      }
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      child.on('error', (e) => {
        state.state = 'error'
        state.log += `\n${e.message}\n`
      })
      child.on('close', (code) => {
        if (state.state === 'running') state.state = code === 0 ? 'done' : 'error'
      })
      return send(res, 200, { job })
    }

    if (req.method === 'GET' && parts[1] === 'prep' && parts[2]) {
      const st = jobs.get(safeId(parts[2]))
      if (!st) return send(res, 404, { error: 'no such job' })
      return send(res, 200, st)
    }

    if (req.method === 'DELETE' && parts[1] === 'songs' && parts[2]) {
      const id = safeId(parts[2])
      if (!id || id === 'demo') return send(res, 400, { error: 'can’t remove that one' })
      const dir = path.join(songsDir, id)
      if (fs.existsSync(path.join(dir, 'song.json'))) fs.rmSync(dir, { recursive: true, force: true })
      rebuildIndex()
      return send(res, 200, { ok: true })
    }

    send(res, 404, { error: 'not found' })
  }

  function rebuildIndex() {
    const songs = []
    for (const id of fs.existsSync(songsDir) ? fs.readdirSync(songsDir) : []) {
      const sj = path.join(songsDir, id, 'song.json')
      if (!fs.existsSync(sj)) continue
      try {
        const d = JSON.parse(fs.readFileSync(sj, 'utf8'))
        songs.push({ id, title: d.title || id, artist: d.artist || '' })
      } catch {
        /* skip broken */
      }
    }
    songs.sort((a, b) => (a.id === 'demo') - (b.id === 'demo') || a.title.localeCompare(b.title))
    fs.writeFileSync(path.join(songsDir, 'index.json'), JSON.stringify({ songs }, null, 2) + '\n')
  }

  function findPython() {
    const cands = []
    if (process.env.FOLLOWSING_PYTHON) cands.push([process.env.FOLLOWSING_PYTHON])
    for (const venv of ['.venv', 'venv']) {
      cands.push([path.join(root, venv, 'bin', 'python')])
      cands.push([path.join(root, venv, 'Scripts', 'python.exe')])
    }
    cands.push(['python3'], ['python'], ['py', '-3'])
    for (const [cmd, ...args] of cands) {
      if (path.isAbsolute(cmd) && !fs.existsSync(cmd)) continue
      if (hasCmd(cmd, [...args, '--version'])) return { cmd, args }
    }
    return null
  }
}

function hasCmd(cmd, args) {
  try {
    return spawnSync(cmd, args, { stdio: 'ignore', timeout: 5000 }).status === 0
  } catch {
    return false
  }
}

function send(res, code, obj) {
  res.statusCode = code
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(obj))
}

/** ids: lowercase slugs only */
function safeId(s) {
  const v = String(s || '')
  return /^[a-z0-9][a-z0-9-]{0,80}$/.test(v) ? v : null
}

/** file names: no paths, no dot-files */
function safeName(s) {
  const v = path.basename(String(s || '')).replace(/[^\p{L}\p{N}._ -]/gu, '_')
  return v && !v.startsWith('.') && v.length < 200 ? v : null
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '')
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let n = 0
    req.on('data', (c) => {
      n += c.length
      if (n > limit) {
        reject(new Error('too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function saveBody(req, dest) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest)
    let n = 0
    req.on('data', (c) => {
      n += c.length
      if (n > MAX_UPLOAD) {
        out.destroy()
        fs.rmSync(dest, { force: true })
        req.destroy()
        reject(new Error('file is larger than 600 MB'))
      }
    })
    req.pipe(out)
    out.on('finish', resolve)
    out.on('error', reject)
  })
}
