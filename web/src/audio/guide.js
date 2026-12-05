import { ANALYSIS_RATE } from './dsp/pitch.js'

/**
 * Load the song's vocal stem and analyse it into a guide melody in a worker.
 * Resolves to { midi, hop, voicedRatio, meanMidi } or null if there is no
 * vocal stem for this song.
 */
export async function loadGuide(url, { signal } = {}) {
  const res = await fetch(url, { signal })
  if (!res.ok) return null
  const type = res.headers.get('content-type') || ''
  if (type.includes('text/html')) return null // dev server's fallback page, not audio
  const bytes = await res.arrayBuffer()
  // An OfflineAudioContext decodes *and* resamples to its own rate.
  const off = new OfflineAudioContext(1, 1, ANALYSIS_RATE)
  const buf = await off.decodeAudioData(bytes)
  const n = buf.length
  const mono = new Float32Array(n)
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c)
    for (let i = 0; i < n; i++) mono[i] += d[i] / buf.numberOfChannels
  }
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./guide.worker.js', import.meta.url), { type: 'module' })
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = (e) => resolve(e.data)
      worker.onerror = (e) => reject(new Error(e.message || 'guide analysis failed'))
      signal?.addEventListener('abort', () => reject(signal.reason))
      worker.postMessage({ samples: mono, sampleRate: buf.sampleRate }, [mono.buffer])
    })
  } finally {
    worker.terminate()
  }
}
