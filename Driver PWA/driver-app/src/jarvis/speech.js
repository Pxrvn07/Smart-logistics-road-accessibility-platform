/**
 * Microphone and voice, wrapped so the rest of the assistant never touches a
 * vendor-prefixed global.
 *
 * IMPORTANT, and stated plainly because it cuts against this app's whole
 * premise: the *intent model* runs on-device and offline, but browser speech
 * recognition may not. Chrome on desktop streams audio to Google's servers;
 * Chrome on Android and Safari can use an on-device recogniser. There is no
 * way to ask which one you got. So the assistant always offers a typed input
 * that needs no microphone and no signal, and every answer it gives is
 * computed locally from data already on the device.
 *
 * Nothing here is required for the assistant to work — it degrades to typing.
 */

const SpeechRecognitionCtor =
  typeof window !== 'undefined'
    ? window.SpeechRecognition || window.webkitSpeechRecognition
    : null

export const canListen = Boolean(SpeechRecognitionCtor)
export const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window

/**
 * Wake phrases, and the things a recogniser hears instead.
 *
 * "jarvis" is not in any recogniser's language model, so it comes back as
 * whatever real word is closest — consistently "travis", "service", "jarvis"
 * with an s, and so on. Accepting only the correct spelling means the wake
 * word works maybe half the time, which reads as the assistant being broken.
 */
const WAKE_PATTERNS = [
  'hey jarvis', 'hi jarvis', 'ok jarvis', 'okay jarvis', 'jarvis',
  'hey travis', 'hey service', 'hey jervis', 'hey javis', 'hey jarvis is',
  'travis', 'jervis', 'javis', 'jarvis is', 'jar vis', 'hey jarvi', 'jarvi',
]

/** Web Speech language tags for the app's languages, best effort. */
const SPEECH_LANG = { en: 'en-IN', as: 'as-IN', bn: 'bn-IN', ne: 'ne-NP', lus: 'en-IN' }

export const speechLang = code => SPEECH_LANG[code] || 'en-IN'

/**
 * Find the wake phrase and return whatever followed it.
 *
 * `{ woke, command }` — `woke` is whether the phrase was heard at all,
 * `command` the remainder ("hey jarvis what's my eta" -> "what's my eta").
 * An empty remainder means the driver said only the wake word and is waiting
 * to be asked.
 */
export function splitWake(transcript) {
  const norm = String(transcript || '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim()
  let hit = null
  for (const pattern of WAKE_PATTERNS) {
    const at = norm.indexOf(pattern)
    // Earliest match wins, longest at the same position — so "hey jarvis"
    // beats the bare "jarvis" sitting inside it.
    if (at !== -1 && (!hit || at < hit.at || (at === hit.at && pattern.length > hit.pattern.length))) {
      hit = { at, pattern }
    }
  }
  if (!hit) return { woke: false, command: '' }
  return { woke: true, command: norm.slice(hit.at + hit.pattern.length).trim() }
}

/**
 * A restarting speech recogniser.
 *
 * `continuous` recognition stops on its own — after silence, after an error,
 * when the tab is backgrounded — and a wake word that quietly stops listening
 * after two minutes is worse than no wake word at all. This restarts itself
 * until told to stop, backing off if the browser is refusing outright so a
 * denied microphone permission cannot spin.
 */
export function createRecognizer({ lang = 'en-IN', onResult, onStateChange, onError }) {
  if (!SpeechRecognitionCtor) return null

  let recognition = null
  let wantRunning = false
  let restartDelay = 300
  let restartTimer = null
  let stopped = false

  const build = () => {
    const r = new SpeechRecognitionCtor()
    r.lang = lang
    r.continuous = true
    r.interimResults = true
    r.maxAlternatives = 1

    r.onresult = event => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]
        const transcript = result[0]?.transcript || ''
        if (!transcript.trim()) continue
        restartDelay = 300
        onResult?.({ transcript, isFinal: result.isFinal })
      }
    }

    r.onerror = event => {
      // `no-speech` and `aborted` are normal punctuation in a continuous
      // session, not failures worth telling the driver about.
      if (event.error === 'no-speech' || event.error === 'aborted') return
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        wantRunning = false
        onStateChange?.('denied')
        onError?.(event.error)
        return
      }
      // Network errors just mean this browser's recogniser is the remote kind
      // and the signal went. Back off; typing still works.
      restartDelay = Math.min(restartDelay * 2, 15000)
      onError?.(event.error)
    }

    r.onend = () => {
      if (!wantRunning || stopped) {
        onStateChange?.('idle')
        return
      }
      clearTimeout(restartTimer)
      restartTimer = setTimeout(() => {
        if (!wantRunning || stopped) return
        try {
          r.start()
          onStateChange?.('listening')
        } catch {
          /* already starting; the next onend will retry */
        }
      }, restartDelay)
    }

    return r
  }

  return {
    start() {
      if (stopped || wantRunning) return
      wantRunning = true
      recognition = recognition || build()
      try {
        recognition.start()
        onStateChange?.('listening')
      } catch {
        /* start() throws if already running, which is harmless */
      }
    },
    stop() {
      wantRunning = false
      clearTimeout(restartTimer)
      try {
        recognition?.stop()
      } catch {
        /* not running */
      }
      onStateChange?.('idle')
    },
    dispose() {
      stopped = true
      wantRunning = false
      clearTimeout(restartTimer)
      try {
        recognition?.abort()
      } catch {
        /* not running */
      }
      recognition = null
    },
    setLang(next) {
      lang = next
      if (recognition) recognition.lang = next
    },
  }
}

/**
 * When the assistant is talking, the microphone is still open — so it hears
 * itself. Left alone, an answer containing the word "report" is transcribed
 * back in and runs as a command, and two of these commands reach the control
 * room. This flag lets the caller drop anything recognised while Jarvis has
 * the floor.
 *
 * A timestamp rather than a boolean because `onend` can arrive late (or, on
 * some browsers, not at all), and the recogniser emits its final transcript a
 * beat after the audio stops. The tail covers both.
 */
const SELF_ECHO_TAIL_MS = 700
let speakingUntil = 0

export const isSpeaking = () =>
  (canSpeak && window.speechSynthesis.speaking) || Date.now() < speakingUntil

/** Speak a line, cancelling anything already being said. */
export function speak(text, lang = 'en-IN') {
  if (!canSpeak || !text) return
  try {
    window.speechSynthesis.cancel()
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = lang
    utterance.rate = 1.02
    utterance.pitch = 1
    // Guess the duration up front: if `onend` never fires the guard still
    // lifts, and if it does fire it shortens the window to the real length.
    speakingUntil = Date.now() + Math.min(30000, 400 + text.length * 70)
    const done = () => {
      speakingUntil = Date.now() + SELF_ECHO_TAIL_MS
    }
    utterance.onend = done
    utterance.onerror = done
    window.speechSynthesis.speak(utterance)
  } catch {
    /* synthesis is a nicety; the reply is on screen either way */
  }
}

export function stopSpeaking() {
  if (!canSpeak) return
  try {
    window.speechSynthesis.cancel()
  } catch {
    /* nothing to cancel */
  }
  speakingUntil = Date.now() + SELF_ECHO_TAIL_MS
}
