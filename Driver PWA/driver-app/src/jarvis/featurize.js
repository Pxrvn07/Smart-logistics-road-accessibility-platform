/**
 * Feature extraction for the intent model.
 *
 * This is a line-for-line mirror of `features()` in model/train_intents.py. If
 * the two ever disagree the model still returns confident-looking answers, they
 * are just wrong — there is no error to catch. model.json therefore ships
 * fixtures recording the exact indices Python produced for a handful of
 * probes, and parity.test.js asserts this file reproduces them.
 *
 * Any edit here needs the same edit there, and a re-run of the trainer.
 */

const CHAR_NGRAM = 4

/** Lowercase, collapse every non-alphanumeric run to one space, trim. */
export function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Word unigrams + bigrams, plus character 4-grams over the space-padded string.
 *
 * The character grams are what survive a recogniser mangling a word:
 * "landslide" heard as "land slide" keeps almost all of its character grams
 * while sharing no word feature with the trained form at all.
 */
export function features(text) {
  const norm = normalize(text)
  if (!norm) return []

  const out = []
  const words = norm.split(' ')
  for (let i = 0; i < words.length; i++) out.push('w:' + words[i])
  for (let i = 0; i + 1 < words.length; i++) out.push('w:' + words[i] + '_' + words[i + 1])

  const padded = ' ' + norm + ' '
  for (let i = 0; i + CHAR_NGRAM <= padded.length; i++) {
    out.push('c:' + padded.slice(i, i + CHAR_NGRAM))
  }
  return out
}

/**
 * Active feature indices for a text, given the model's vocabulary map.
 * Sorted and de-duplicated so the result is comparable with the fixtures.
 */
export function activeIndices(text, vocabIndex) {
  const seen = new Set()
  for (const f of features(text)) {
    const i = vocabIndex.get(f)
    if (i !== undefined) seen.add(i)
  }
  return Array.from(seen).sort((a, b) => a - b)
}
