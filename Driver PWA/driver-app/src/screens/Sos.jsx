import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLiveQuery } from 'dexie-react-hooks'
import { db, SOS_TYPES } from '../db/db.js'
import {
  getActive,
  resumeSos,
  retryDelivery,
  startSos,
  stopSos,
  subscribeSos,
} from '../sos/sos.js'
import { useLink } from '../hooks/useLink.js'
import { relativeTime } from '../components/common.jsx'
import { Phone, Pin, Refresh } from '../components/icons.jsx'

const HOLD_MS = 1500

/**
 * Dial 112 (India's single emergency number).
 *
 * Present on BOTH the idle and the active screen. It used to appear only once
 * an SOS was already running, which put the platform in front of the phone
 * network: a driver who needs an ambulance had to raise an in-app alert first
 * to find the button that calls one. The mesh alert and the phone call solve
 * different problems and neither is a precondition for the other.
 */
function CallEmergency() {
  const { t } = useTranslation()
  return (
    <a className="btn danger block" href="tel:112">
      <Phone width="17" height="17" />
      {t('sos.call_emergency')}
    </a>
  )
}

export default function Sos() {
  const { t } = useTranslation()
  const { linkUp } = useLink()
  const [type, setType] = useState('accident')
  const [active, setActive] = useState(getActive())
  const [held, setHeld] = useState(0)
  const [confirmingStop, setConfirmingStop] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const holdStart = useRef(null)
  const fillTimer = useRef(null)
  const armTimer = useRef(null)

  const alerts = useLiveQuery(
    () => db.alerts.orderBy('created_at').reverse().limit(6).toArray(),
    [],
    []
  )

  useEffect(() => {
    resumeSos()
    return subscribeSos(setActive)
  }, [])

  const endHold = useCallback(() => {
    clearTimeout(armTimer.current)
    armTimer.current = null
    clearInterval(fillTimer.current)
    fillTimer.current = null
    holdStart.current = null
    setHeld(0)
  }, [])

  const beginHold = useCallback(() => {
    if (active || holdStart.current != null) return
    holdStart.current = Date.now()
    navigator.vibrate?.(30)

    // Arming is driven by a timer, never by requestAnimationFrame: browsers
    // suspend rAF entirely while a page is hidden or throttled, and an SOS must
    // never silently fail to fire. The interval below only paints the fill.
    armTimer.current = setTimeout(() => {
      endHold()
      navigator.vibrate?.([60, 40, 120])
      startSos(type)
    }, HOLD_MS)

    clearInterval(fillTimer.current)
    fillTimer.current = setInterval(() => {
      if (holdStart.current == null) return
      setHeld(Math.min(1, (Date.now() - holdStart.current) / HOLD_MS))
    }, 50)
  }, [active, type, endHold])

  // A finger that drifts off the button mid-hold used to cancel the SOS
  // silently — in a moving cab that is most of them. Capturing the pointer
  // keeps the gesture bound to this button until the finger actually lifts,
  // wherever it wanders to, so only a real release cancels.
  const onPointerDown = useCallback(
    e => {
      e.currentTarget.setPointerCapture?.(e.pointerId)
      beginHold()
    },
    [beginHold]
  )

  // Hold-to-confirm with no keyboard equivalent is unreachable for anyone
  // driving the app by switch or keyboard. Space/Enter held down does the same
  // thing; preventDefault stops the browser turning the keypress into a click.
  const onKeyDown = useCallback(
    e => {
      if (e.key !== ' ' && e.key !== 'Enter') return
      e.preventDefault()
      if (e.repeat) return
      beginHold()
    },
    [beginHold]
  )

  const onKeyUp = useCallback(
    e => {
      if (e.key !== ' ' && e.key !== 'Enter') return
      endHold()
    },
    [endHold]
  )

  useEffect(() => endHold, [endHold])

  // Leaving the confirm open across a state change would let a driver return to
  // a half-answered "stand down?" on an alert that is no longer the same one.
  useEffect(() => {
    if (!active) setConfirmingStop(false)
  }, [active])

  const onRetry = useCallback(async () => {
    setRetrying(true)
    try {
      await retryDelivery()
    } finally {
      setRetrying(false)
    }
  }, [])

  /* ---------------------------------------------------------- active view */
  if (active) {
    const started = new Date(active.started_at)
    const buffered = active.unsent_pings || 0
    return (
      <main className="screen sos-screen">
        <section
          className="card"
          style={{
            borderColor: 'var(--danger)',
            background: 'linear-gradient(180deg, rgba(198,107,107,.16), var(--surface))',
          }}
        >
          {/* assertive: this replaces the whole screen the moment an SOS fires,
              and a driver who cannot see it needs to hear that it went. */}
          <div className="row between" role="status" aria-live="assertive">
            <span className="pill danger">
              <span className="dot pulse" />
              {t('sos.active')}
            </span>
            <span className="tiny muted">
              {t('sos.active_since', { time: started.toLocaleTimeString() })}
            </span>
          </div>
          <h2 style={{ fontSize: 20, marginTop: 10 }}>{t(`sos.types.${active.type}`)}</h2>

          {/* Delivery is the one fact the driver most needs, so it is a banner
              rather than a line of prose — and when it has not landed, the way
              to try again is right there instead of only on the next reconnect. */}
          {active.delivered ? (
            <div className="banner ok" style={{ marginTop: 10 }}>
              {t('sos.sent')}
            </div>
          ) : (
            <div
              className="banner warn"
              style={{
                marginTop: 10,
                flexDirection: 'column',
                alignItems: 'stretch',
                gap: 10,
              }}
            >
              <span>{t('sos.queued')}</span>
              <button
                className="btn sm"
                onClick={onRetry}
                disabled={!linkUp || retrying}
                style={{ alignSelf: 'flex-start' }}
              >
                <Refresh width="13" height="13" className={retrying ? 'spin' : undefined} />
                {retrying ? t('sos.retrying') : t('sos.retry')}
              </button>
            </div>
          )}

          <hr className="sep" />

          <div className="col" style={{ gap: 7 }}>
            <div className="row between small">
              <span className="muted">{t('sos.sharing')}</span>
              <span className="pill ok">
                <span className="dot pulse" />
                {t('sos.pings_sent', { count: active.pings || 0 })}
              </span>
            </div>
            {/* Pings buffer silently while there is no signal. Saying so is the
                difference between "the control room is tracking me" and "the
                control room has my position from six minutes ago". */}
            {buffered > 0 && (
              <div className="row between tiny">
                <span className="muted">{t('sos.queued_pings')}</span>
                <span className="pill warn">{t('sos.pings_buffered', { count: buffered })}</span>
              </div>
            )}
            {active.fix && (
              <div className="row between small">
                <span className="muted">
                  <Pin width="13" height="13" /> {t('report.location')}
                </span>
                <span className="mono">
                  {active.fix.lat.toFixed(5)}, {active.fix.lng.toFixed(5)}
                </span>
              </div>
            )}
            {active.fix?.at && (
              <div className="row between tiny muted">
                <span>{t('sos.last_fix', { time: new Date(active.fix.at).toLocaleTimeString() })}</span>
                {active.fix.accuracy != null && (
                  <span>{t('report.accuracy', { m: active.fix.accuracy })}</span>
                )}
              </div>
            )}
            {active.geo_error === 'denied' && (
              <div className="banner warn tiny">{t('report.location_denied')}</div>
            )}
          </div>

          <hr className="sep" />

          <h3>{t('sos.recipients')}</h3>
          <div className="row wrap" style={{ gap: 6 }}>
            {(active.alert.recipients || []).map(r => (
              <span key={r} className="pill">
                {r}
              </span>
            ))}
          </div>

          {/* Standing down was a native confirm(). That dialog is not styled,
              not translated, and is suppressed outright by some in-app
              browsers — which would have made the SOS impossible to cancel.
              Two in-app taps, with the destructive one clearly labelled. */}
          {confirmingStop ? (
            <div className="col" style={{ gap: 8, marginTop: 14 }}>
              <span className="small">{t('sos.cancel_confirm')}</span>
              <div className="row" style={{ gap: 8 }}>
                <button className="btn grow" onClick={() => stopSos()}>
                  {t('sos.cancel_yes')}
                </button>
                <button className="btn grow" onClick={() => setConfirmingStop(false)}>
                  {t('sos.cancel_no')}
                </button>
              </div>
            </div>
          ) : (
            <button
              className="btn block"
              style={{ marginTop: 14 }}
              onClick={() => setConfirmingStop(true)}
            >
              {t('sos.cancel')}
            </button>
          )}
        </section>

        <CallEmergency />
      </main>
    )
  }

  /* ------------------------------------------------------------ idle view */
  return (
    <main className="screen sos-screen">
      <section className="card">
        <h2>{t('sos.title')}</h2>
        <p className="small muted" style={{ margin: '0 0 12px' }}>
          {t('sos.subtitle')}
        </p>

        <h3>{t('sos.type_label')}</h3>
        <div className="chips">
          {SOS_TYPES.map(s => (
            <button
              key={s.id}
              className="chip"
              aria-pressed={type === s.id}
              onClick={() => setType(s.id)}
            >
              <span className="ico" aria-hidden>
                {s.icon}
              </span>
              <span>{t(`sos.types.${s.id}`)}</span>
            </button>
          ))}
        </div>

        {!linkUp && (
          <div className="banner warn" style={{ marginTop: 12 }}>
            {t('sos.queued')}
          </div>
        )}
      </section>

      <button
        className="btn danger sos-btn"
        style={{
          // .sos-btn overrides this on wide screens, where the button should
          // own the column rather than sit at a phone-sized 190px.
          height: 190,
          borderRadius: 22,
          fontSize: 19,
          flexDirection: 'column',
          gap: 10,
          position: 'relative',
          overflow: 'hidden',
        }}
        onPointerDown={onPointerDown}
        onPointerUp={endHold}
        onPointerCancel={endHold}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={endHold}
        onContextMenu={e => e.preventDefault()}
      >
        {/* fill sweeps across as the driver holds */}
        <span
          aria-hidden
          style={{
            position: 'absolute',
            inset: 0,
            background: 'rgba(255,255,255,.28)',
            transform: `scaleX(${held})`,
            transformOrigin: 'left',
            transition: held === 0 ? 'transform .2s ease' : 'none',
          }}
        />
        <span style={{ position: 'relative', fontSize: 46, lineHeight: 1 }} aria-hidden>
          🆘
        </span>
        <span style={{ position: 'relative' }}>
          {held > 0
            ? t('sos.holding', { s: Math.max(0, ((1 - held) * HOLD_MS) / 1000).toFixed(1) })
            : t('sos.hold')}
        </span>
      </button>

      <CallEmergency />

      <section className="card">
        <h3>{t('sos.history')}</h3>
        {alerts.length === 0 ? (
          <p className="empty" style={{ padding: 10 }}>
            {t('sos.no_history')}
          </p>
        ) : (
          <div className="col" style={{ gap: 8 }}>
            {alerts.map(a => (
              <div key={a.id + a.status} className="row between small">
                <span className="truncate grow">
                  {t(`sos.types.${a.event.replace('sos_', '')}`, a.event)}
                  <span className="muted tiny"> · {relativeTime(new Date(a.created_at).toISOString(), t)}</span>
                </span>
                {/* The raw contract value ("stood_down") used to be rendered
                    straight into the UI, in English, in every language. */}
                <span className={a.status === 'stood_down' ? 'pill' : 'pill danger'}>
                  {t(`sos.status.${a.status}`, a.status)}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </main>
  )
}
