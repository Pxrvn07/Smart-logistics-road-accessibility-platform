import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Close, Mic, MicOff, Phone, Send, Sparkle } from '../components/icons.jsx'
import { useJarvis } from './useJarvis.js'
import SiriWave from './SiriWave.jsx'
import './jarvis.css'

const EXAMPLES = [
  'Brief me',
  "What's my ETA",
  'How risky is my route',
  'Where am I',
  'Report a landslide',
  'Am I online',
]

const STAGE_CAPTION = {
  awake: 'Listening…',
  confirm: 'Yes or no?',
  busy: 'Working…',
}

const STATUS_TEXT = {
  idle: 'Say “hey Jarvis”',
  awake: 'Listening…',
  busy: 'Working…',
  confirm: 'Waiting for yes or no',
}

/**
 * `status` is the phase of the conversation and `listening` is whether the
 * microphone is on; they are independent. Typing a command moves the phase to
 * `idle`, which must not start claiming "say hey Jarvis" at someone who never
 * turned the microphone on.
 */
function statusText(status, listening, canListen, micState) {
  if (!canListen) return 'Type a command'
  // Denial outranks everything: telling someone to say "hey Jarvis" at a
  // microphone the browser has blocked is the least useful thing on screen.
  if (micState === 'denied') return 'Microphone blocked'
  if (!listening) return 'Tap the mic to listen'
  if (status === 'off') return 'Starting…'
  return STATUS_TEXT[status] || status
}

function Turn({ turn }) {
  return (
    <div className="jarvis-turn" data-role={turn.role}>
      <div className="jarvis-bubble">{turn.text}</div>
      {turn.lines?.length > 0 && (
        <div className="jarvis-lines">
          {turn.lines.map((line, i) => (
            <span key={i}>{line}</span>
          ))}
        </div>
      )}
      {turn.call && (
        <a className="btn danger sm" href={`tel:${turn.call}`}>
          <Phone width="14" height="14" /> Call {turn.call}
        </a>
      )}
    </div>
  )
}

export default function Jarvis() {
  const { t } = useTranslation()
  const jarvis = useJarvis()
  const [draft, setDraft] = useState('')
  const logRef = useRef(null)

  const { open, turns, interim, status, pending } = jarvis

  // Keep the newest turn in view. A driver glancing down has no time to scroll.
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [turns, interim, pending])

  const submit = e => {
    e.preventDefault()
    const text = draft.trim()
    if (!text) return
    setDraft('')
    jarvis.submitText(text)
  }

  if (!open) {
    return (
      <button
        className="jarvis-fab"
        data-live={jarvis.listening && jarvis.micState !== 'denied'}
        onClick={jarvis.openPanel}
        aria-label={t('jarvis.open')}
      >
        {jarvis.listening && jarvis.micState !== 'denied' ? (
          <span className="jarvis-fab-dot" />
        ) : (
          <Sparkle width="17" height="17" />
        )}
        Jarvis
      </button>
    )
  }

  const live =
    jarvis.listening && jarvis.micState !== 'denied' && (status === 'idle' || status === 'awake')
  const engaged = status === 'awake' || status === 'confirm' || status === 'busy'

  return (
    <>
      <button className="jarvis-scrim" aria-label={t('jarvis.close')} onClick={jarvis.closePanel} />
      <section className="jarvis-panel" role="dialog" aria-label="J.A.R.V.I.S. assistant">
        <header className="jarvis-head">
          <span className="jarvis-icon">
            <Sparkle width="18" height="18" />
          </span>
          <div className="grow">
            <h2>J.A.R.V.I.S.</h2>
            <p>{t('jarvis.tagline')}</p>
          </div>
          <button className="jarvis-close" onClick={jarvis.closePanel} aria-label={t('jarvis.close')}>
            <Close width="17" height="17" />
          </button>
        </header>

        <div className="jarvis-log" ref={logRef}>
          {turns.length === 0 ? (
            <div className="jarvis-empty">
              <strong>{t('jarvis.greeting')}</strong>
              <span className="tiny">{t('jarvis.hint')}</span>
              <div className="jarvis-examples">
                {EXAMPLES.map(ex => (
                  <button key={ex} className="jarvis-example" onClick={() => jarvis.submitText(ex)}>
                    {ex}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            turns.map(turn => <Turn key={turn.id} turn={turn} />)
          )}

          {/* Confirmation is offered as buttons as well as by voice: if the
              recogniser is the reason the driver is stuck, asking them to
              speak again is not a way out. */}
          {pending && (
            <div className="row" style={{ gap: 8 }}>
              <button
                className={pending.tone === 'danger' ? 'btn danger grow' : 'btn primary grow'}
                onClick={() => jarvis.answerConfirm(true)}
              >
                {pending.label}
              </button>
              <button className="btn grow" onClick={() => jarvis.answerConfirm(false)}>
                {t('jarvis.cancel')}
              </button>
            </div>
          )}
        </div>

        {/* The wave only mounts while Jarvis is engaged. It opens a second
            microphone stream to read levels, and holding that open for the
            whole always-listening session would cost battery for an animation
            nobody is looking at. */}
        {engaged ? (
          <div className="jarvis-stage" data-thinking={status === 'busy'}>
            <SiriWave active={status !== 'busy'} thinking={status === 'busy'} height={88} />
            <div className="jarvis-stage-caption">{interim || STAGE_CAPTION[status]}</div>
          </div>
        ) : (
          <div className="jarvis-interim">{interim}</div>
        )}

        <div className="jarvis-foot">
          {jarvis.error === 'mic-denied' && (
            <div className="banner warn tiny">{t('jarvis.mic_denied')}</div>
          )}
          {jarvis.error === 'mic-network' && (
            <div className="banner warn tiny">{t('jarvis.mic_network')}</div>
          )}
          {!jarvis.canListen && <div className="banner tiny">{t('jarvis.no_mic')}</div>}

          <form className="jarvis-input-row" onSubmit={submit}>
            {jarvis.canListen && (
              <button
                type="button"
                className="btn jarvis-mic"
                data-awake={status === 'awake' || status === 'confirm'}
                onClick={jarvis.nudge}
                aria-label={jarvis.listening ? t('jarvis.talk') : t('jarvis.enable_mic')}
                title={jarvis.listening ? t('jarvis.talk') : t('jarvis.enable_mic')}
              >
                {jarvis.listening && jarvis.micState !== 'denied' ? (
                  <Mic width="19" height="19" />
                ) : (
                  <MicOff width="19" height="19" />
                )}
              </button>
            )}
            <input
              className="input"
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder={t('jarvis.placeholder')}
              aria-label={t('jarvis.placeholder')}
            />
            <button type="submit" className="btn primary jarvis-send" aria-label={t('jarvis.send')}>
              <Send width="18" height="18" />
            </button>
          </form>

          <div className="row between">
            <span className="jarvis-status">
              {live ? <Mic width="12" height="12" /> : <MicOff width="12" height="12" />}
              {statusText(status, jarvis.listening, jarvis.canListen, jarvis.micState)}
            </span>
            {jarvis.info && (
              <span className="tiny muted" title="Runs on this device — no server, no API key">
                {t('jarvis.on_device', {
                  n: jarvis.info.intents,
                  acc: Math.round(jarvis.info.metrics.held_out_command_accuracy * 100),
                })}
              </span>
            )}
          </div>
        </div>
      </section>
    </>
  )
}
