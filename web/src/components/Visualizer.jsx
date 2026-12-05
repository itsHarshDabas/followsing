import { forwardRef, useImperativeHandle, useLayoutEffect, useRef } from 'react'

const BARS = 56

/**
 * Soft spectrum glow behind the transport, plus an `--energy` value fed to the
 * background orbs. Drawn from the rAF loop; reads the engine's AnalyserNode.
 */
const Visualizer = forwardRef(function Visualizer({ engine, ambientRef }, ref) {
  const canvasRef = useRef(null)
  const data = useRef(null)
  const levels = useRef(new Float32Array(BARS))
  const energy = useRef(0)

  useLayoutEffect(() => {
    const c = canvasRef.current
    const fit = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      c.width = Math.round(c.clientWidth * dpr)
      c.height = Math.round(c.clientHeight * dpr)
    }
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(c)
    return () => ro.disconnect()
  }, [])

  useImperativeHandle(ref, () => ({
    update() {
      const c = canvasRef.current
      const an = engine.analyser
      if (!c) return
      const lv = levels.current
      let bass = 0
      if (an && engine.playing) {
        if (!data.current || data.current.length !== an.frequencyBinCount) {
          data.current = new Uint8Array(an.frequencyBinCount)
        }
        an.getByteFrequencyData(data.current)
        const d = data.current
        // use the musical lower ~70% of bins, slightly log-spaced
        const usable = Math.floor(d.length * 0.7)
        for (let i = 0; i < BARS; i++) {
          const a = Math.floor(Math.pow(i / BARS, 1.6) * usable)
          const b = Math.max(a + 1, Math.floor(Math.pow((i + 1) / BARS, 1.6) * usable))
          let m = 0
          for (let k = a; k < b; k++) m = Math.max(m, d[k])
          const v = m / 255
          lv[i] += (v - lv[i]) * (v > lv[i] ? 0.5 : 0.12)
        }
        bass = (d[1] + d[2] + d[3] + d[4]) / (4 * 255)
      } else {
        let any = false
        for (let i = 0; i < BARS; i++) {
          lv[i] *= 0.9
          if (lv[i] > 0.003) any = true
        }
        if (!any && energy.current < 0.002) return
      }
      energy.current += (bass - energy.current) * 0.15
      ambientRef.current?.style.setProperty('--energy', energy.current.toFixed(3))

      const g = c.getContext('2d')
      const W = c.width
      const H = c.height
      g.clearRect(0, 0, W, H)
      const gap = W / BARS
      const bw = Math.max(2, gap * 0.42)
      const grad = g.createLinearGradient(0, 0, W, 0)
      grad.addColorStop(0, 'rgba(255,122,198,0.9)')
      grad.addColorStop(0.5, 'rgba(176,140,255,0.9)')
      grad.addColorStop(1, 'rgba(110,200,255,0.9)')
      g.fillStyle = grad
      for (let i = 0; i < BARS; i++) {
        const h = Math.max(bw, lv[i] * H * 0.95)
        const x = i * gap + (gap - bw) / 2
        const y = H - h
        g.globalAlpha = 0.25 + lv[i] * 0.6
        g.beginPath()
        g.roundRect(x, y, bw, h, bw / 2)
        g.fill()
      }
      g.globalAlpha = 1
    },
  }))

  return <canvas className="viz" ref={canvasRef} aria-hidden="true" />
})

export default Visualizer
