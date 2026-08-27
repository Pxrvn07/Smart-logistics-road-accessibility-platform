import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { classify, loadModel, modelInfo } from './classify.js'
import { handle } from './respond.js'
import { yesNo } from './slots.js'
import { getListenPref, setListenPref, subscribeListenPref } from './listenPref.js'
import {
  canListen,
  canSpeak,
  createRecognizer,
  isSpeaking,
  speak,
  speechLang,
  splitWake,
  stopSpeaking,
} from './speech.js'

/**
 * The assistant's state machine.
 *
 *   idle   — microphone open, waiting to hear the wake phrase. Everything else
 *            said in the cab is discarded without being classified.
 *   awake  — wake phrase heard, the next thing said is treated as a command.
 *   busy   — running a handler.
 *   confirm— an action is staged and waiting for yes or no.
 *
 * The wake gate matters for more than politeness: it is the first of two
 * defences against a mishearing turning into a real alert. The second is that
 * the two intents which reach the control room stage a confirmation instead of
 * firing. See respond.js.
 */
const AWAKE_TIMEOUT_MS = 12000

/**
 * Listening is opt-in, and the choice is remembered.
 *
 * Starting the recogniser the moment the panel opens throws a microphone
 * permission prompt at a driver who may only have wanted to read their ETA —
 * and on a phone that prompt lands over the road. The first tap on the mic
 * arms it; after that it comes up listening, because a wake word you have to
 * re-enable every session is not a wake word.
 */
/**
 * Has the microphone already been granted in a previous session?
 *
 * If so the recogniser can start on load with no prompt and no tap, which is
 * what "always awake" has to mean. The Permissions API is missing on Safari,
 * where this resolves null and the first tap does the work instead.
 */
async function micAlreadyGranted() {
  try {
    if (!navigator.permissions?.query) return null
    const status = await navigator.permissions.query({ name: 'microphone' })
    return status.state === 'granted'
  } catch {
    return null
  }
}

let turnId = 0

export function useJarvis() {
  const navigate = useNavigate()
  const { i18n } = useTranslation()

  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState('off')
  const [micState, setMicState] = useState('idle')
  const [interim, setInterim] = useState('')
  const [turns, setTurns] = useState([])
  const [pending, setPending] = useState(null)
  const [error, setError] = useState(null)
  const [listening, setListening] = useState(getListenPref)

  const awakeTimer = useRef(null)
  // The recogniser callback is created once and closes over its first render,
  // so anything it reads has to live in a ref rather than in state.
  const stateRef = useRef({ status: 'off', pending: null })

  const setPhase = useCallback(next => {
    stateRef.current.status = next
    setStatus(next)
  }, [])

  const addTurn = useCallback(turn => {
    setTurns(prev => [...prev.slice(-19), { id: ++turnId, at: Date.now(), ...turn }])
  }, [])

  const say = useCallback(
    (text, extra = {}) => {
      addTurn({ role: 'jarvis', text, ...extra })
      if (canSpeak) speak(text, speechLang(i18n.resolvedLanguage))
    },
    [addTurn, i18n.resolvedLanguage]
  )

  const clearPending = useCallback(() => {
    setPending(null)
    stateRef.current.pending = null
  }, [])

  /**
   * Open the window in which speech is treated as a command.
   *
   * A staged confirmation expires with that window rather than outliving it.
   * It used to persist forever, and because a pending action swallows the next
   * utterance whole, a driver who asked for a report and then got distracted
   * came back to an assistant that answered "yes or no?" to everything —
   * including the command they were actually trying to give.
   */
  const armAwake = useCallback(() => {
    clearTimeout(awakeTimer.current)
    setPhase(stateRef.current.pending ? 'confirm' : 'awake')
    awakeTimer.current = setTimeout(() => {
      if (stateRef.current.pending) {
        clearPending()
        addTurn({ role: 'jarvis', text: 'That timed out — nothing was sent.' })
      }
      const phase = stateRef.current.status
      if (phase === 'awake' || phase === 'confirm') setPhase('idle')
    }, AWAKE_TIMEOUT_MS)
  }, [addTurn, clearPending, setPhase])

  /** Run one command through the model and the handlers. */
  const runCommand = useCallback(
    async text => {
      const trimmed = String(text || '').trim()
      if (!trimmed) return
      clearTimeout(awakeTimer.current)
      addTurn({ role: 'you', text: trimmed })
      setInterim('')

      // A staged action owns the next utterance entirely — "yes" must never be
      // re-classified as some other intent while a confirmation is open.
      const staged = stateRef.current.pending
      if (staged) {
        const answer = yesNo(trimmed)
        if (answer === true) {
          clearPending()
          setPhase('busy')
          try {
            const result = await staged.run()
            say(result?.say || 'Done.', { lines: result?.lines })
          } catch (err) {
            say("That didn't go through. " + String(err?.message || err))
          }
          setPhase('idle')
          return
        }
        if (answer === false) {
          clearPending()
          say('Cancelled.')
          setPhase('idle')
          return
        }
        say('Sorry — yes or no?')
        armAwake()
        return
      }

      setPhase('busy')
      try {
        await loadModel()
        const guess = classify(trimmed)
        if (!guess.accepted) {
          say("I didn't catch that. Say “help” to hear what I can do.")
          setPhase('idle')
          return
        }
        const result = await handle(guess.intent, trimmed, {
          navigate,
          i18n,
          refreshRoute: () => window.dispatchEvent(new Event('ner:route:refresh')),
        })
        say(result.say, { lines: result.lines, call: result.call, intent: guess.intent })
        if (result.confirm) {
          const staged2 = { ...result.confirm }
          setPending(staged2)
          stateRef.current.pending = staged2
          setPhase('confirm')
          armAwake()
          return
        }
      } catch (err) {
        say('Something went wrong: ' + String(err?.message || err))
      }
      setPhase('idle')
    },
    [addTurn, armAwake, clearPending, i18n, navigate, say, setPhase]
  )

  const runCommandRef = useRef(runCommand)
  runCommandRef.current = runCommand

  /** Everything the microphone hears, before the wake gate. */
  const onHeard = useCallback(
    ({ transcript, isFinal }) => {
      // Jarvis talking over an open microphone. Its own words are not input.
      if (isSpeaking()) return

      if (!isFinal) {
        setInterim(transcript)
        return
      }
      setInterim('')
      const phase = stateRef.current.status
      const { woke, command } = splitWake(transcript)

      if (woke) {
        stopSpeaking()
        // Hearing its name is what brings the panel up — the driver should not
        // have to find a button first.
        setOpen(true)
        if (command) {
          runCommandRef.current(command)
        } else {
          armAwake()
          say('Yes?')
        }
        return
      }
      // No wake phrase. Only act on it if we are already awake or holding a
      // confirmation — otherwise this is two people talking in a cab.
      if (phase === 'awake' || phase === 'confirm') runCommandRef.current(transcript)
    },
    [armAwake, say]
  )

  const onHeardRef = useRef(onHeard)
  onHeardRef.current = onHeard

  // ---- microphone lifecycle ------------------------------------------------
  //
  // Deliberately not gated on `open`. Jarvis listens for its name for as long
  // as the app is running; hearing it is what opens the panel, not the other
  // way round.
  useEffect(() => {
    if (!listening || !canListen) return undefined
    const recognizer = createRecognizer({
      lang: speechLang(i18n.resolvedLanguage),
      onResult: payload => onHeardRef.current(payload),
      onStateChange: next => {
        setMicState(next)
        if (next === 'denied') setError('mic-denied')
      },
      onError: code => {
        if (code === 'network') setError('mic-network')
      },
    })
    recognizer?.start()
    setPhase('idle')
    return () => {
      recognizer?.dispose()
      setPhase('off')
      setMicState('idle')
    }
  }, [listening, i18n.resolvedLanguage, setPhase])

  // Warm the weights as soon as the panel opens so the first command does not
  // wait on the fetch. runCommand awaits loadModel() too, so this is only ever
  // a head start, never a precondition.
  useEffect(() => {
    if (!open && !listening) return undefined
    let alive = true
    loadModel().catch(() => alive && setError('model'))
    return () => {
      alive = false
    }
  }, [open, listening])

  // Settings has the same switch; follow it.
  useEffect(() => subscribeListenPref(setListening), [])

  // If the microphone was granted in an earlier session, come up listening
  // without waiting to be asked.
  useEffect(() => {
    let alive = true
    micAlreadyGranted().then(granted => {
      if (alive && granted && getListenPref()) setListening(true)
    })
    return () => {
      alive = false
    }
  }, [])

  useEffect(
    () => () => {
      clearTimeout(awakeTimer.current)
      stopSpeaking()
    },
    []
  )

  const openPanel = useCallback(() => {
    setOpen(true)
    setError(null)
  }, [])

  const closePanel = useCallback(() => {
    setOpen(false)
    stopSpeaking()
    clearTimeout(awakeTimer.current)
    clearPending()
    setInterim('')
  }, [clearPending])

  /**
   * The mic button does two jobs: the first tap turns listening on at all,
   * and every tap after that is a tap-to-talk that stands in for the wake
   * word — useful when the cab is loud enough that "hey Jarvis" won't land.
   */
  const toggleListening = useCallback(() => {
    setListening(prev => {
      const next = !prev
      setListenPref(next)
      if (!next) {
        setError(null)
        setPhase('off')
      }
      return next
    })
  }, [setPhase])

  const nudge = useCallback(() => {
    stopSpeaking()
    if (!listening) {
      toggleListening()
      return
    }
    armAwake()
  }, [armAwake, listening, toggleListening])

  const answerConfirm = useCallback(
    accepted => runCommandRef.current(accepted ? 'yes' : 'no'),
    []
  )

  return {
    open,
    openPanel,
    closePanel,
    status,
    micState,
    interim,
    turns,
    pending,
    error,
    listening,
    toggleListening,
    canListen,
    canSpeak,
    info: modelInfo(),
    submitText: runCommand,
    nudge,
    answerConfirm,
    clear: () => setTurns([]),
  }
}
