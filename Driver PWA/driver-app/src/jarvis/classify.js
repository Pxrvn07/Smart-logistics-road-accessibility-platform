/**
 * Intent classifier — runs entirely on the device.
 *
 * A multinomial logistic regression over the n-gram features in featurize.js,
 * trained by model/train_intents.py and shipped as int8 weights in model.js.
 * There is no request, no key and no fallback service: the model is 53 KB of
 * the bundle and answers in well under a millisecond, which is the only design
 * that works on a road where the signal drops for an hour at a time.
 *
 * The model is loaded lazily. A driver who never opens the assistant should
 * never pay to download it, and first paint over 2G is the budget that matters.
 */
import { features } from './featurize.js'

let loading = null
let model = null

/** Decode base64 into the Int8Array of weights, laid out [feature][class]. */
function decodeWeights(b64) {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Int8Array(bytes.buffer)
}

export async function loadModel() {
  if (model) return model
  if (!loading) {
    loading = import('./model.js').then(mod => {
      const raw = mod.default || mod
      const vocabIndex = new Map()
      raw.vocab.forEach((feature, i) => vocabIndex.set(feature, i))
      model = {
        ...raw,
        vocabIndex,
        weights: decodeWeights(raw.weights_i8_b64),
        numClasses: raw.classes.length,
      }
      return model
    })
  }
  return loading
}

/** True once the weights are in memory; used to show a one-off loading state. */
export function isModelReady() {
  return model !== null
}

export function modelInfo() {
  if (!model) return null
  const { version, trained, metrics, classes } = model
  return {
    version,
    trained,
    metrics,
    // `unknown` is the model's bin for chatter, not something anyone can ask
    // for — counting it would advertise one more command than exists.
    intents: classes.filter(c => c !== 'unknown').length,
  }
}

function softmax(scores) {
  let max = -Infinity
  for (const s of scores) if (s > max) max = s
  let sum = 0
  const out = new Array(scores.length)
  for (let i = 0; i < scores.length; i++) {
    out[i] = Math.exp(scores[i] - max)
    sum += out[i]
  }
  for (let i = 0; i < out.length; i++) out[i] /= sum
  return out
}

/**
 * Classify one utterance.
 *
 * Returns `{ intent, confidence, runnerUp, accepted }`. `accepted` is false
 * when the model predicted `unknown` or scored below the threshold the trainer
 * calibrated against real chatter — the caller must not act on a rejected
 * result. One of these intents raises an emergency alert, so guessing at a
 * half-heard sentence is worse than admitting the miss.
 */
export function classify(text) {
  if (!model) throw new Error('classify() before loadModel() resolved')

  const { vocabIndex, weights, intercepts, scale, classes, numClasses, threshold } = model

  const active = []
  const seen = new Set()
  for (const f of features(text)) {
    const i = vocabIndex.get(f)
    if (i !== undefined && !seen.has(i)) {
      seen.add(i)
      active.push(i)
    }
  }

  const scores = intercepts.slice()
  if (active.length > 0) {
    // Binary presence, L2-normalised — every active feature contributes the
    // same 1/sqrt(k), exactly as vectorize() does in the trainer.
    const weight = scale / Math.sqrt(active.length)
    for (const f of active) {
      const row = f * numClasses
      for (let c = 0; c < numClasses; c++) scores[c] += weights[row + c] * weight
    }
  }

  const probs = softmax(scores)
  let best = 0
  let second = -1
  for (let c = 1; c < numClasses; c++) if (probs[c] > probs[best]) best = c
  for (let c = 0; c < numClasses; c++) {
    if (c !== best && (second < 0 || probs[c] > probs[second])) second = c
  }

  const intent = classes[best]
  const confidence = probs[best]
  return {
    intent,
    confidence,
    runnerUp: second >= 0 ? { intent: classes[second], confidence: probs[second] } : null,
    accepted: intent !== 'unknown' && confidence >= threshold && active.length > 0,
  }
}
