/**
 * Live microphone loudness, for the waveform.
 *
 * SpeechRecognition gives you words and nothing else — no access to the audio
 * it is listening to. So the visualiser opens its own getUserMedia stream and
 * runs an AnalyserNode over it.
 *
 * That is a second microphone consumer, which is why it is *not* held open for
 * the whole always-listening session: it starts when Jarvis actually wakes and
 * stops a moment after it finishes. Idle wake-word listening costs one stream,
 * not two.
 */

let ctx = null
let stream = null
let analyser = null
let data = null
let refs = 0
let starting = null

/** Root-mean-square of the current frame, roughly 0..1 with speech near 0.1-0.4. */
export function currentLevel() {
  if (!analyser || !data) return 0
  analyser.getByteTimeDomainData(data)
  let sum = 0
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128
    sum += v * v
  }
  return Math.sqrt(sum / data.length)
}

/**
 * Acquire the meter. Reference-counted, so several components can ask without
 * fighting over the stream. Resolves false when the mic is unavailable — the
 * wave then falls back to its idle motion rather than freezing.
 */
export async function acquireLevel() {
  refs++
  if (analyser) return true
  if (starting) return starting

  starting = (async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) return false
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      const Ctx = window.AudioContext || window.webkitAudioContext
      if (!Ctx) return false
      ctx = new Ctx()
      // Safari suspends new contexts until a gesture; this runs from a tap or
      // from a wake word that followed one, so it is allowed to resume.
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {})
      analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      analyser.smoothingTimeConstant = 0.75
      data = new Uint8Array(analyser.fftSize)
      ctx.createMediaStreamSource(stream).connect(analyser)
      return true
    } catch {
      return false
    } finally {
      starting = null
    }
  })()

  return starting
}

/** Release one reference; the stream closes when the last holder lets go. */
export function releaseLevel() {
  refs = Math.max(0, refs - 1)
  if (refs > 0) return
  try {
    stream?.getTracks().forEach(track => track.stop())
  } catch {
    /* already stopped */
  }
  try {
    ctx?.close()
  } catch {
    /* already closed */
  }
  ctx = null
  stream = null
  analyser = null
  data = null
}
