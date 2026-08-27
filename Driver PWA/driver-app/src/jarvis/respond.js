/**
 * Intent -> answer, and intent -> action.
 *
 * Every answer is composed from state already on this device: the cached
 * route, the IndexedDB queue, the mesh snapshot, the live SOS. Nothing here
 * asks a server what to say, so the assistant is exactly as useful in a valley
 * with no bars as it is in Guwahati.
 *
 * Two intents can put something in front of the control room — filing a report
 * and raising an SOS — and both return a `confirm` instead of doing it. A
 * recogniser that mishears road noise as "there's been an accident" must not be
 * able to scramble a patrol unit on its own. Everything else is either a
 * question or trivially reversible, and runs immediately.
 */
import { getActive, startSos, stopSos } from '../sos/sos.js'
import { counts, enqueueReport, syncNow } from '../db/queue.js'
import { getMeshState, runRelayDemo } from '../mesh/mesh.js'
import { snapshot as linkSnapshot, toggleDeadZone } from '../net/link.js'
import { getCurrentFix } from '../hooks/useGeolocation.js'
import { fetchRoute } from '../api/client.js'
import { VEHICLE_ID, uuid } from '../config.js'
import { INCIDENT_TYPES } from '../db/db.js'
import { emergencyType, incidentType, language as languageSlot } from './slots.js'

const ROUTE_CACHE_KEY = 'ner.route.cache'

/**
 * counts() builds its result by reducing over the rows, so a state with no
 * rows is simply absent — `q.pending` is undefined, not 0, on a clean device.
 * Reading it straight into a sentence says "undefined waiting".
 */
async function queueCounts() {
  const q = await counts()
  const pending = (q.pending || 0) + (q.relaying || 0)
  return { total: q.total || 0, pending, synced: q.synced || 0, failed: q.failed || 0 }
}

/**
 * The route, read straight from the cache useRoute() maintains.
 *
 * Deliberately not the useRoute() hook: mounting a second copy would fire its
 * own fetch on every screen the assistant is open on, and the cache is written
 * on every successful load anyway, so this is the same data without the
 * duplicate request.
 */
export function cachedRoute() {
  try {
    const raw = localStorage.getItem(ROUTE_CACHE_KEY)
    return raw ? JSON.parse(raw).route || null : null
  } catch {
    return null
  }
}

// ---- formatting for the ear, not the eye ---------------------------------
//
// Screen labels compress ("3h 22m", "AS-01-EG-4417"); speech must not. A
// synthesiser reading "3h" says "three h", and a registration read as a word
// is unintelligible.

function spokenDuration(mins) {
  const m = Math.max(0, Math.round(mins || 0))
  const h = Math.floor(m / 60)
  const rem = m % 60
  if (h && rem) return `${h} hour${h > 1 ? 's' : ''} ${rem} minute${rem > 1 ? 's' : ''}`
  if (h) return `${h} hour${h > 1 ? 's' : ''}`
  return `${rem} minute${rem === 1 ? '' : 's'}`
}

/** "AS-01-EG-4417" -> "A S 0 1 E G 4 4 1 7", so it is read out, not pronounced. */
const spokenId = id => String(id || '').replace(/-/g, ' ').split('').join(' ').replace(/\s+/g, ' ').trim()

const placeName = value =>
  !value ? 'unknown' : typeof value === 'string' ? value.split(',')[0].trim() : value.name || 'unknown'

const riskWord = risk => (risk >= 0.6 ? 'high' : risk >= 0.3 ? 'moderate' : 'low')

const STATUS_WORD = {
  clear: 'clear',
  caution: 'caution',
  high_risk: 'high risk',
  blocked: 'blocked',
}

const INCIDENT_WORD = {
  landslide: 'landslide',
  flood: 'flooding',
  blocked_road: 'blocked road',
  bridge_damage: 'bridge damage',
  heavy_rain: 'heavy rain',
}

const EMERGENCY_WORD = {
  accident: 'accident',
  breakdown: 'breakdown',
  medical: 'medical emergency',
  danger: 'danger',
}

const LANGUAGE_WORD = { en: 'English', as: 'Assamese', bn: 'Bengali', ne: 'Nepali', lus: 'Mizo' }

/** "a accident" is what a template gets you; these are spoken aloud. */
const article = word => (/^[aeiou]/i.test(word) ? 'an' : 'a')
const sentenceCase = text => text.charAt(0).toUpperCase() + text.slice(1)

const NO_ROUTE = {
  say: "I don't have a route on this device yet. Ask me to refresh the route once you have signal.",
}

/**
 * Handle one classified utterance.
 *
 * `ctx` supplies the things only React can provide: `navigate`, `i18n`, and
 * `refreshRoute`. Returns `{ say, lines?, confirm? }` — `say` is spoken and
 * shown, `lines` are shown only (coordinates and registrations are miserable
 * to listen to), and `confirm` defers the action until the driver agrees.
 */
export async function handle(intent, text, ctx) {
  switch (intent) {
    // ---- the full briefing: "tell me everything" -------------------------
    case 'route.brief': {
      const route = cachedRoute()
      if (!route) return NO_ROUTE
      const link = linkSnapshot()
      const queue = await queueCounts()
      const sos = getActive()
      const km = (route.segments || []).reduce((a, s) => a + (s.distance_km || 0), 0)
      const worst = [...(route.segments || [])].sort((a, b) => (b.risk || 0) - (a.risk || 0))[0]

      const parts = [
        `You're running ${placeName(route.origin)} to ${placeName(route.destination)}.`,
        `${spokenDuration(route.eta_min)} to go, ${Math.round(km)} kilometres.`,
        route.delay_min > 0 ? `Running ${spokenDuration(route.delay_min)} behind.` : 'No delay.',
        `Overall risk is ${riskWord(route.risk || 0)}.`,
      ]
      if (worst && (worst.risk || 0) >= 0.3) {
        parts.push(`Worst section is ${worst.name}, ${riskWord(worst.risk)} risk.`)
      }
      parts.push(link.deadZone ? 'You are in a simulated dead zone.' : link.linkUp ? 'You have signal.' : 'No signal right now.')
      if (queue.pending > 0) parts.push(`${queue.pending} report${queue.pending > 1 ? 's' : ''} still waiting to send.`)
      if (sos) parts.push('An SOS is active.')

      return {
        say: parts.join(' '),
        lines: [
          `${placeName(route.origin)} → ${placeName(route.destination)}`,
          `ETA ${spokenDuration(route.eta_min)} · ${Math.round(km)} km · delay ${route.delay_min || 0} min`,
          `Risk ${riskWord(route.risk || 0)} (${Math.round((route.risk || 0) * 100)}%)`,
          `Vehicle ${route.vehicle?.vehicle_id || '—'} · ${route.vehicle?.cargo || '—'}`,
          `Link ${link.deadZone ? 'dead zone' : link.linkUp ? 'up' : 'down'} · queue ${queue.pending} pending, ${queue.synced} synced`,
        ],
      }
    }

    case 'route.eta': {
      const route = cachedRoute()
      if (!route) return NO_ROUTE
      const km = (route.segments || []).reduce((a, s) => a + (s.distance_km || 0), 0)
      const delay = route.delay_min || 0
      return {
        say:
          `${spokenDuration(route.eta_min)} to ${placeName(route.destination)}, ` +
          `about ${Math.round(km)} kilometres. ` +
          (delay > 0 ? `You're ${spokenDuration(delay)} behind schedule.` : "You're on schedule."),
      }
    }

    case 'route.risk': {
      const route = cachedRoute()
      if (!route) return NO_ROUTE
      const segments = route.segments || []
      const risky = segments.filter(s => (s.risk || 0) >= 0.3 || s.status === 'blocked')
      if (risky.length === 0) {
        return { say: `Overall risk is ${riskWord(route.risk || 0)}. Nothing flagged on any section ahead.` }
      }
      const worst = [...risky].sort((a, b) => (b.risk || 0) - (a.risk || 0))
      return {
        say:
          `Overall risk is ${riskWord(route.risk || 0)}. ` +
          `${risky.length} section${risky.length > 1 ? 's' : ''} flagged. ` +
          `The worst is ${worst[0].name}, ${STATUS_WORD[worst[0].status] || worst[0].status}, ` +
          `${Math.round((worst[0].risk || 0) * 100)} percent risk.`,
        lines: worst.map(s => `${s.name} — ${STATUS_WORD[s.status] || s.status} · ${Math.round((s.risk || 0) * 100)}%`),
      }
    }

    case 'route.segments': {
      const route = cachedRoute()
      if (!route) return NO_ROUTE
      const segments = route.segments || []
      if (!segments.length) return { say: 'That route has no segments listed.' }
      return {
        say:
          `${segments.length} section${segments.length > 1 ? 's' : ''}. ` +
          segments
            .map((s, i) => `${i + 1}, ${s.name}, ${STATUS_WORD[s.status] || s.status}, ${spokenDuration(s.eta_min)}.`)
            .join(' '),
        lines: segments.map((s, i) => `${i + 1}. ${s.name} — ${s.distance_km} km · ${STATUS_WORD[s.status] || s.status}`),
      }
    }

    case 'vehicle.info': {
      const route = cachedRoute()
      const v = route?.vehicle
      if (!v) return NO_ROUTE
      return {
        say: `You're in ${spokenId(v.vehicle_id)}. Driver ${v.driver_name}. Carrying ${v.cargo}.`,
        lines: [`Vehicle ${v.vehicle_id}`, `Driver ${v.driver_name}`, `Cargo ${v.cargo}`, v.type && `Type ${v.type}`].filter(Boolean),
      }
    }

    case 'location.current': {
      const fix = await getCurrentFix()
      // Never null: it falls back to a simulated corridor position so the app
      // works on a denied desktop. Say so rather than reading it out as fact.
      const where = `Latitude ${fix.lat.toFixed(3)}, longitude ${fix.lng.toFixed(3)}`
      if (fix.simulated) {
        return {
          say: `I don't have a real fix — location is ${fix.error === 'denied' ? 'blocked' : 'unavailable'}. Falling back to the last known corridor position: ${where}.`,
          lines: [`${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)} (simulated)`],
        }
      }
      return {
        say:
          where +
          (fix.accuracy != null ? `, accurate to about ${Math.round(fix.accuracy)} metres.` : '.'),
        lines: [`${fix.lat.toFixed(5)}, ${fix.lng.toFixed(5)}`],
      }
    }

    case 'queue.status': {
      const q = await queueCounts()
      if (q.total === 0) return { say: "You haven't filed any reports from this device." }
      return {
        say:
          `${q.total} report${q.total > 1 ? 's' : ''} on this device. ` +
          `${q.synced} sent, ${q.pending} waiting` +
          (q.failed ? `, ${q.failed} failed.` : '.'),
        lines: [`${q.pending} pending · ${q.synced} synced${q.failed ? ` · ${q.failed} failed` : ''}`],
      }
    }

    case 'link.status': {
      const link = linkSnapshot()
      if (link.deadZone) return { say: "You're in a simulated dead zone. Reports will queue and relay over the mesh." }
      return {
        say: link.linkUp
          ? 'You have signal. The control room is reachable.'
          : 'No signal. Anything you file will queue until it comes back.',
      }
    }

    case 'mesh.status': {
      const mesh = getMeshState()
      // Every known peer is returned, each flagged with whether it is actually
      // within a hop. "Peers in range" has to mean the ones in range.
      const peers = (mesh.peers || []).filter(p => p.inRange)
      return {
        say:
          `You're node ${mesh.self?.label || '?'}. ` +
          (peers.length === 0
            ? 'No peers in range.'
            : `${peers.length} peer${peers.length > 1 ? 's' : ''} in range: ${peers.map(p => p.label).join(', ')}.`),
        lines: peers.map(p => `Node ${p.label} — ${p.vehicle_id || 'unknown vehicle'}`),
      }
    }

    case 'sos.status': {
      const sos = getActive()
      if (!sos) return { say: 'No SOS is active.' }
      const mins = Math.round((Date.now() - new Date(sos.started_at).getTime()) / 60000)
      return {
        say:
          `${sentenceCase(article(EMERGENCY_WORD[sos.type] || sos.type))} ${EMERGENCY_WORD[sos.type] || sos.type} SOS has been active for ${spokenDuration(mins)}. ` +
          (sos.delivered ? 'The control room has it.' : 'It has not been delivered yet.') +
          ` ${sos.pings || 0} location update${sos.pings === 1 ? '' : 's'} sent.`,
      }
    }

    // ---- navigation -------------------------------------------------------
    case 'nav.route':
    case 'nav.report':
    case 'nav.sos':
    case 'nav.mesh':
    case 'nav.settings': {
      const path = { 'nav.route': '/home', 'nav.report': '/report', 'nav.sos': '/sos', 'nav.mesh': '/mesh', 'nav.settings': '/settings' }[intent]
      const label = { '/home': 'the route screen', '/report': 'reports', '/sos': 'the SOS screen', '/mesh': 'the mesh screen', '/settings': 'settings' }[path]
      ctx.navigate(path)
      return { say: `Opening ${label}.` }
    }

    // ---- actions that reach the control room: confirm first ---------------
    case 'report.file': {
      const type = incidentType(text)
      if (!type) {
        ctx.navigate('/report')
        return { say: `I didn't catch which kind. I've opened the report form — pick one: ${INCIDENT_TYPES.map(i => INCIDENT_WORD[i.id]).join(', ')}.` }
      }
      return {
        say: `File ${article(INCIDENT_WORD[type])} ${INCIDENT_WORD[type]} report at your current position? Say yes to send it.`,
        confirm: {
          label: `File ${INCIDENT_WORD[type]} report`,
          run: async () => {
            const fix = await getCurrentFix()
            const link = linkSnapshot()
            await enqueueReport({
              event_id: uuid(),
              type,
              lat: fix?.lat ?? null,
              lng: fix?.lng ?? null,
              accuracy: fix?.accuracy ?? null,
              timestamp: new Date().toISOString(),
              photo: null,
              note: 'Filed by voice',
              vehicle_id: VEHICLE_ID,
            })
            if (link.linkUp) {
              const res = await syncNow()
              return {
                say: res.uploaded > 0
                  ? `${sentenceCase(INCIDENT_WORD[type])} report sent to the control room.`
                  : `${sentenceCase(INCIDENT_WORD[type])} report saved. It'll upload when the connection settles.`,
              }
            }
            return { say: `No signal, so the ${INCIDENT_WORD[type]} report is queued. It'll go out automatically.` }
          },
        },
      }
    }

    case 'sos.raise': {
      if (getActive()) return { say: 'An SOS is already active. Say "cancel the SOS" to stand it down.' }
      const type = emergencyType(text) || 'danger'
      return {
        say: `Raise ${article(EMERGENCY_WORD[type])} ${EMERGENCY_WORD[type]} SOS and start sharing your location? Say yes to send it.`,
        confirm: {
          label: `Raise ${EMERGENCY_WORD[type]} SOS`,
          tone: 'danger',
          run: async () => {
            await startSos(type)
            ctx.navigate('/sos')
            const sos = getActive()
            const label = sentenceCase(EMERGENCY_WORD[type])
            return {
              say: sos?.delivered
                ? `${label} SOS raised. The control room has it and I'm sharing your location.`
                : `${label} SOS raised. No signal yet, so it's queued and relaying over the mesh. I'm still tracking your position.`,
            }
          },
        },
      }
    }

    case 'sos.cancel': {
      if (!getActive()) return { say: 'There is no active SOS to stand down.' }
      return {
        say: 'Stand down the active SOS? Say yes to confirm.',
        confirm: {
          label: 'Stand down SOS',
          tone: 'danger',
          run: async () => {
            await stopSos()
            return { say: 'SOS stood down. The control room has been told.' }
          },
        },
      }
    }

    case 'call.emergency':
      // A tel: link cannot be followed without a user gesture on most
      // browsers, so this hands the driver a button rather than pretending.
      return { say: 'Tap to call 112.', call: '112' }

    // ---- reversible actions: just do them ---------------------------------
    case 'sync.now': {
      const link = linkSnapshot()
      if (!link.linkUp) return { say: "There's no signal, so there's nothing I can push right now. It'll go automatically." }
      const before = await queueCounts()
      if (before.pending === 0) return { say: 'Nothing waiting. Everything has been sent.' }
      const res = await syncNow()
      if (res.skipped) return { say: "A sync is already running. I'll let it finish." }
      return {
        say: res.uploaded > 0
          ? `Sent ${res.uploaded} report${res.uploaded > 1 ? 's' : ''}.`
          : "Nothing went through. I'll keep them queued.",
      }
    }

    case 'route.refresh': {
      const link = linkSnapshot()
      if (!link.linkUp) return { say: "No signal, so I can't fetch a new route. You're still on the last one I have." }
      try {
        const route = await fetchRoute()
        localStorage.setItem(ROUTE_CACHE_KEY, JSON.stringify({ route, at: Date.now() }))
        ctx.refreshRoute?.()
        return { say: `Route updated. ${spokenDuration(route.eta_min)} to ${placeName(route.destination)}.` }
      } catch {
        return { say: "I couldn't reach the control room for a new route. Keeping the one you have." }
      }
    }

    case 'lang.set': {
      const code = languageSlot(text)
      if (!code) return { say: `Which language? I can switch to ${Object.values(LANGUAGE_WORD).join(', ')}.` }
      await ctx.i18n.changeLanguage(code)
      return {
        say:
          `Switched the app to ${LANGUAGE_WORD[code]}.` +
          (code === 'en' ? '' : " I'll keep speaking English — I only understand English commands for now."),
      }
    }

    case 'deadzone.toggle': {
      const on = toggleDeadZone()
      return {
        say: on
          ? 'Dead zone on. The app will behave as though you have no signal.'
          : 'Dead zone off. You are back online.',
      }
    }

    case 'mesh.relay_demo': {
      ctx.navigate('/mesh')
      runRelayDemo()
      return { say: 'Running the relay demo on the mesh screen.' }
    }

    case 'help':
      return {
        say:
          'I can brief you on your route, ETA, risk and segments, tell you where you are, ' +
          'check your signal, mesh peers and report queue, file a road report, raise or stand down an SOS, ' +
          'sync your reports, refresh the route and change the language. Just say "hey Jarvis" and ask.',
        lines: [
          '"brief me" — everything at once',
          '"what\'s my ETA" · "how risky is my route"',
          '"where am I" · "am I online" · "mesh status"',
          '"report a landslide" · "send an SOS"',
          '"sync now" · "open settings" · "switch to Bengali"',
        ],
      }

    default:
      return { say: "I didn't catch that. Say \"help\" to hear what I can do." }
  }
}
