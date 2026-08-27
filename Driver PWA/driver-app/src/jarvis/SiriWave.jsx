import { useEffect, useRef } from 'react'
import { acquireLevel, currentLevel, releaseLevel } from './audioLevel.js'

/**
 * The listening waveform.
 *
 * Several sine waves of different frequency and speed, each with its own
 * travelling envelope so the ends taper and the middle swells, drawn with
 * additive blending so overlaps brighten. That layering is what stops it
 * reading as "a sine wave" and starts it reading as a voice.
 *
 * Amplitude follows the real microphone level, attacking fast and releasing
 * slowly — a meter that tracks loudness symmetrically looks jittery, because
 * speech is spiky. Rising quickly and falling gently is what makes it feel
 * like it is listening to you rather than sampling you.
 *
 * Colours come from the app tokens, read off the canvas element at mount, so
 * this stays in the dashboard palette rather than restating hex codes.
 */

const WAVES = [
  // freq: cycles across the width · speed: phase drift · scale: share of height
  { freq: 1.0, speed: -0.6, scale: 1.0, alpha: 0.9, tone: 0 },
  { freq: 1.7, speed: 0.9, scale: 0.72, alpha: 0.7, tone: 1 },
  { freq: 2.6, speed: -1.35, scale: 0.5, alpha: 0.55, tone: 2 },
  { freq: 3.9, speed: 1.8, scale: 0.32, alpha: 0.4, tone: 1 },
]

/**
 * The floor the wave never drops below while it is awake.
 *
 * Most of the time Jarvis is listening, nobody is speaking yet — and at a
 * literal zero the wave collapses to a flat line, which reads as "not
 * working" exactly when it most needs to read as "go ahead". So silence has
 * its own slow breath, and the voice rides on top of it.
 */
const IDLE_BREATH = t => 0.2 + Math.sin(t * 1.25) * 0.07 + Math.sin(t * 0.47) * 0.04

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

export default function SiriWave({ active = true, height = 84, thinking = false }) {
  const canvasRef = useRef(null)
  const frameRef = useRef(0)
  const levelRef = useRef(0)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return undefined

    const styles = getComputedStyle(canvas)
    const tones = [
      styles.getPropertyValue('--accent').trim() || '#6d9ec5',
      styles.getPropertyValue('--accent-soft').trim() || '#9fc5e5',
      styles.getPropertyValue('--ok-vivid').trim() || '#34d399',
    ]

    const ctx = canvas.getContext('2d')
    let width = 0
    let cssHeight = 0
    let disposed = false

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const rect = canvas.getBoundingClientRect()
      width = rect.width
      cssHeight = rect.height
      canvas.width = Math.max(1, Math.round(rect.width * dpr))
      canvas.height = Math.max(1, Math.round(rect.height * dpr))
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)

    // Reduced motion is honoured by not animating at all — dimming a canvas
    // that is still running at 60fps is not what that setting asks for. One
    // static frame still shows the driver that Jarvis is engaged, and the
    // microphone meter is never opened.
    const still = prefersReducedMotion()

    let mounted = true
    if (!still) {
      acquireLevel().then(ok => {
        if (!mounted && ok) releaseLevel()
      })
    }

    const start = performance.now()

    const draw = now => {
      if (disposed) return
      const t = (now - start) / 1000

      // Attack fast, release slow.
      const raw = active && !still ? Math.min(1, currentLevel() * 3.4) : 0
      const prev = levelRef.current
      levelRef.current = raw > prev ? prev + (raw - prev) * 0.45 : prev + (raw - prev) * 0.07
      const level = levelRef.current

      // While a handler is running there is nothing to listen to, so the wave
      // drives itself faster — busy should look different from waiting.
      const pulse = thinking && !still ? 0.42 + Math.sin(t * 3.4) * 0.18 : 0
      const breath = still ? 0.12 : IDLE_BREATH(t)
      // Voice rides on top of the breath rather than replacing it, so loud
      // speech swells the shape instead of switching it to a different one.
      const amplitude = Math.min(1, Math.max(breath + level * 0.8, pulse))

      ctx.clearRect(0, 0, width, cssHeight)
      ctx.globalCompositeOperation = 'lighter'

      const mid = cssHeight / 2
      const room = cssHeight / 2 - 2

      for (const wave of WAVES) {
        ctx.beginPath()
        ctx.lineWidth = 2.2
        ctx.strokeStyle = tones[wave.tone]
        // A soft bloom on each stroke; with additive blending the crossings
        // brighten into the glow that makes this read as light rather than ink.
        ctx.shadowBlur = 8
        ctx.shadowColor = tones[wave.tone]
        ctx.globalAlpha = wave.alpha * (0.45 + amplitude * 0.55)

        const step = Math.max(1, width / 220)
        for (let x = 0; x <= width; x += step) {
          const ratio = x / width
          // Taper to nothing at both ends, and let the swell travel, so the
          // shape is never left-right symmetric.
          const envelope = Math.pow(Math.sin(Math.PI * ratio), 2.2)
          const travel = 0.72 + 0.28 * Math.sin(t * 0.9 + ratio * Math.PI * 2)
          const y =
            mid +
            Math.sin(ratio * Math.PI * 2 * wave.freq + t * wave.speed * 2.4) *
              envelope *
              travel *
              room *
              wave.scale *
              amplitude
          if (x === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.stroke()
      }

      ctx.globalAlpha = 1
      ctx.shadowBlur = 0
      ctx.globalCompositeOperation = 'source-over'
      if (!still) frameRef.current = requestAnimationFrame(draw)
    }

    frameRef.current = requestAnimationFrame(draw)

    return () => {
      disposed = true
      mounted = false
      cancelAnimationFrame(frameRef.current)
      observer.disconnect()
      if (!still) releaseLevel()
    }
  }, [active, thinking])

  return (
    <canvas
      ref={canvasRef}
      className="jarvis-wave"
      style={{ height }}
      aria-hidden="true"
    />
  )
}
