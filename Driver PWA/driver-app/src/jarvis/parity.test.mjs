/**
 * The JS featuriser and classifier must reproduce Python's output exactly.
 *
 * Drift between the two is silent: the model keeps returning confident
 * answers, they are just wrong ones. model.js carries fixtures recording
 * what Python computed for a set of probes; this asserts we match.
 *
 *   node src/jarvis/parity.test.mjs
 */
import assert from 'node:assert/strict'
import { activeIndices, normalize } from './featurize.js'
import { classify, loadModel } from './classify.js'
import raw from './model.js'
import { splitWake } from './speech.js'
import { emergencyType, incidentType, language, yesNo } from './slots.js'
const vocabIndex = new Map(raw.vocab.map((f, i) => [f, i]))

let failures = 0
const check = (name, fn) => {
  try {
    fn()
    console.log(`  ok   ${name}`)
  } catch (err) {
    failures++
    console.log(`  FAIL ${name}\n       ${err.message.split('\n')[0]}`)
  }
}

console.log(`model v${raw.version} — ${raw.classes.length} classes, ${raw.vocab.length} features`)

check('normalize strips punctuation and case', () => {
  assert.equal(normalize("What's my ETA?"), 'what s my eta')
  assert.equal(normalize('  Hey,  JARVIS!!  '), 'hey jarvis')
  assert.equal(normalize('---'), '')
})

for (const fx of raw.fixtures) {
  check(`features match Python: "${fx.text}"`, () => {
    assert.deepEqual(activeIndices(fx.text, vocabIndex), fx.indices)
  })
}

await loadModel()

for (const fx of raw.fixtures) {
  check(`intent + confidence match Python: "${fx.text}"`, () => {
    const got = classify(fx.text)
    assert.equal(got.intent, fx.intent)
    // int8 weights, so allow a hair of drift from Python's float32 path.
    assert.ok(
      Math.abs(got.confidence - fx.confidence) < 0.02,
      `confidence ${got.confidence.toFixed(4)} vs ${fx.confidence}`
    )
  })
}

check('chatter is refused, not forced into an intent', () => {
  const got = classify('the tea was too sweet')
  assert.equal(got.accepted, false)
})

check('empty input is refused', () => {
  assert.equal(classify('   ').accepted, false)
})

// ---- wake gate -----------------------------------------------------------

check('wake phrase is found and the command split off', () => {
  assert.deepEqual(splitWake('hey jarvis what is my eta'), { woke: true, command: 'what is my eta' })
  assert.deepEqual(splitWake('Jarvis, brief me.'), { woke: true, command: 'brief me' })
  assert.deepEqual(splitWake('hey jarvis'), { woke: true, command: '' })
})

check('recogniser mishearings of "jarvis" still wake it', () => {
  for (const heard of ['hey travis where am i', 'hey service where am i', 'hey javis where am i']) {
    assert.equal(splitWake(heard).woke, true, heard)
    assert.equal(splitWake(heard).command, 'where am i', heard)
  }
})

check('the longest wake phrase at a position wins', () => {
  // "hey jarvis" contains "jarvis"; matching the shorter one would leave a
  // stray "hey" glued to the front of every command.
  assert.equal(splitWake('hey jarvis sync now').command, 'sync now')
})

check('ordinary cab talk does not wake it', () => {
  assert.equal(splitWake('the road is beautiful here').woke, false)
  assert.equal(splitWake('lets stop for tea').woke, false)
})

// ---- slots ---------------------------------------------------------------

check('incident slots prefer the most specific phrase', () => {
  assert.equal(incidentType('there is a landslide ahead'), 'landslide')
  assert.equal(incidentType('the road is blocked'), 'blocked_road')
  // "bridge damage" must beat the bare "bridge" sitting inside it
  assert.equal(incidentType('report bridge damage'), 'bridge_damage')
  assert.equal(incidentType('nothing relevant'), null)
})

check('emergency and language slots resolve', () => {
  assert.equal(emergencyType('there has been an accident'), 'accident')
  assert.equal(emergencyType('someone is hurt'), 'medical')
  assert.equal(language('switch to bengali'), 'bn')
  assert.equal(language('speak mizo'), 'lus')
})

check('deny beats affirm in a mixed answer', () => {
  // "ok no, cancel" must not read as consent: what is staged behind this is an
  // emergency alert or a report to the control room.
  assert.equal(yesNo('ok no cancel'), false)
  assert.equal(yesNo('yes send it'), true)
  assert.equal(yesNo('what time is it'), null)
})

console.log(failures === 0 ? '\nall ok' : `\n${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
