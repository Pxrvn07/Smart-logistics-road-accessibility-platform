/**
 * Slot filling.
 *
 * The classifier decides *what* the driver wants; these decide *which one*.
 * They are closed vocabularies — five incident types, four emergency types,
 * five languages — so a gazetteer is the right tool: exhaustive, inspectable,
 * and incapable of inventing a value the app cannot act on. A learned tagger
 * would be strictly worse here, with more ways to go wrong.
 *
 * Each entry lists the words a recogniser actually emits, mangled forms
 * included ("land slide", "brake down"), matched against the normalised text.
 */
import { normalize } from './featurize.js'

const INCIDENT = {
  landslide: ['landslide', 'land slide', 'landslides', 'rockfall', 'rock fall', 'mudslide', 'slip'],
  flood: ['flood', 'flooding', 'flooded', 'water on the road', 'waterlogged', 'submerged'],
  blocked_road: ['blocked road', 'road blocked', 'blockage', 'obstruction', 'blocked', 'obstructed'],
  bridge_damage: ['bridge damage', 'bridge damaged', 'bridge is broken', 'broken bridge', 'bridge collapsed', 'bridge'],
  heavy_rain: ['heavy rain', 'raining', 'rainfall', 'downpour', 'rain'],
}

const EMERGENCY = {
  accident: ['accident', 'crash', 'collision', 'crashed', 'hit'],
  medical: ['medical', 'ambulance', 'injured', 'hurt', 'bleeding', 'unconscious', 'doctor', 'sick'],
  breakdown: ['breakdown', 'broken down', 'brake down', 'engine', 'tyre', 'tire', 'puncture', 'stalled'],
  danger: ['danger', 'dangerous', 'unsafe', 'threat', 'attacked', 'robbery', 'scared'],
}

const LANGUAGE = {
  en: ['english'],
  as: ['assamese', 'assami', 'asamiya', 'axomiya'],
  bn: ['bengali', 'bangla', 'bengoli'],
  ne: ['nepali', 'nepalese', 'nepal'],
  lus: ['mizo', 'lushai', 'meso', 'mizo tawng'],
}

const AFFIRM = ['yes', 'yeah', 'yep', 'confirm', 'confirmed', 'do it', 'go ahead', 'correct', 'affirmative', 'ok', 'okay', 'send it', 'sure', 'right']
const DENY = ['no', 'nope', 'cancel', 'stop', 'abort', 'never mind', 'nevermind', 'forget it', 'dont', 'do not', 'negative', 'wait']

/**
 * Longest phrase wins.
 *
 * "bridge damage" and "bridge" both match a bridge report, and "blocked road"
 * overlaps "blocked" — scanning shortest-first would classify a damaged bridge
 * as whatever matched first. Ordering by phrase length makes the most specific
 * reading win regardless of how the table happens to be written.
 */
function matchTable(text, table) {
  const norm = ' ' + normalize(text) + ' '
  let best = null
  for (const [id, phrases] of Object.entries(table)) {
    for (const phrase of phrases) {
      if (norm.includes(' ' + phrase + ' ') && (!best || phrase.length > best.length)) {
        best = { id, length: phrase.length, phrase }
      }
    }
  }
  return best ? best.id : null
}

export const incidentType = text => matchTable(text, INCIDENT)
export const emergencyType = text => matchTable(text, EMERGENCY)
export const language = text => matchTable(text, LANGUAGE)

/** `true` / `false` for a clear answer, `null` when it was neither. */
export function yesNo(text) {
  const norm = ' ' + normalize(text) + ' '
  const hit = list => list.some(w => norm.includes(' ' + w + ' '))
  // Deny wins a tie: "ok no, cancel" must not be read as consent, and the
  // things awaiting confirmation here are an emergency alert and a report to
  // the control room.
  if (hit(DENY)) return false
  if (hit(AFFIRM)) return true
  return null
}
