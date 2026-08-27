/**
 * The always-listening preference, shared between the assistant and Settings.
 *
 * Jarvis holds the microphone open for the whole session so the wake word
 * works without being summoned first. That is a real thing to be doing on
 * someone's phone, so the switch for it lives in Settings where a driver would
 * look for it — not only on the assistant's own mic button, which they would
 * have to open the assistant to find.
 *
 * A tiny store rather than React state because both screens need the same
 * value and neither owns the other.
 */
const KEY = 'ner.jarvis.listen'

const listeners = new Set()

/** Default on: an assistant you have to enable every session has no wake word. */
export function getListenPref() {
  try {
    return localStorage.getItem(KEY) !== '0'
  } catch {
    return false
  }
}

export function setListenPref(on) {
  try {
    localStorage.setItem(KEY, on ? '1' : '0')
  } catch {
    /* private mode; the choice just won't persist */
  }
  for (const fn of listeners) {
    try {
      fn(on)
    } catch {
      /* ignore listener errors */
    }
  }
}

export function subscribeListenPref(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
