# J.A.R.V.I.S. intent model

The assistant's language understanding. Trained here, shipped as weights in
`src/jarvis/model.js`, and run on the driver's device — no inference service,
no API key, no request at runtime.

```bash
npm run train:jarvis    # retrain and re-export src/jarvis/model.js
npm run test:jarvis     # assert the JS runtime matches Python exactly
```

## What it is

A multinomial logistic regression over word unigrams/bigrams and character
4-grams, quantised to int8.

| | |
| --- | --- |
| Intents | 25, plus `unknown` |
| Features | 1,200 (pruned from ~5,300) |
| Training utterances | 5,805 (347 hand-written seeds, augmented ×15) |
| Held-out command accuracy | 97.9% |
| Unseen chatter refused | 90% (49 held-out phrases) |
| Size | 53 KB raw, 23 KB gzipped, in its own lazy chunk |

## Why not an LLM in the browser

The smallest generative model that could hold this conversation is two to three
orders of magnitude larger than the entire app, needs WebGPU, and would still
have to be constrained back down to these same 25 commands before anything it
said could be safely acted on. This app is loaded over 2G by drivers in
Arunachal Pradesh.

A classifier over a closed command set is both the smaller tool and the more
correct one. It cannot invent an instruction the app can't carry out, it is
deterministic, and one of these intents raises an emergency alert — that is not
a place for a model that is occasionally creative.

## Why these numbers

Feature count was chosen from the accuracy/size curve, not by feel:

| features | held-out | chatter refused | ≈KB |
| --- | --- | --- | --- |
| 600 | 96.9% | 86% | 26 |
| 900 | 97.4% | 90% | 39 |
| **1200** | **97.9%** | **90%** | **52** |
| 1600 | 98.0% | 92% | 69 |
| 2200 | 98.1% | 90% | 96 |
| 3000 | 98.2% | 92% | 131 |
| 5294 (all) | 98.2% | 92% | 237 |

Accuracy plateaus around 98%; past 1200 features you are paying bytes for
nothing. On a 2G connection those bytes are seconds.

`unknown` is a trained class rather than only a confidence threshold. Rejecting
purely on score let 20% of non-commands through as real intents; giving the
model somewhere to *put* chatter takes that to about 10%, for 0.2pp of command
accuracy. Worth it — see the safety notes below.

Both rejection figures come from 49 held-out phrases, so they move in 2%
steps; treat them as "roughly nine in ten", not as three significant figures.

int8 quantisation is asserted to change under 0.5% of held-out predictions
(currently 1 of 1161). If that assertion ever fires, the export needs to go to
int16, not be loosened.

Training is reproducible: same seed, same `model.js`, byte for byte. Getting
there needed the vocabulary sorted rather than insertion-ordered — it is built
by iterating a `set` of strings, and Python randomises string hashing per
process, so every run had been producing a differently-indexed model.

## Files

| | |
| --- | --- |
| `corpus.py` | Utterances per intent, the augmentation tables, and the chatter sets |
| `train_intents.py` | Featuriser, training, evaluation, export |
| `../src/jarvis/featurize.js` | **Mirror of the Python featuriser** |
| `../src/jarvis/model.js` | Generated. Do not edit |

### The mirror is the fragile part

`features()` exists twice — in `train_intents.py` and in `featurize.js`. If they
drift, nothing throws: the model keeps returning confident answers and they are
quietly wrong. `train_intents.py` therefore exports fixtures recording the exact
feature indices, intent and confidence Python computed for a set of probes, and
`npm run test:jarvis` asserts the JS reproduces all three. Change one side and
that test fails, which is the point.

## Adding an intent

1. Add it to `INTENTS` in `corpus.py` with ~20 spoken-sounding seeds. Write how
   people *talk*, not how they type: fragments, no punctuation, contractions
   the way a recogniser emits them.
2. Add a `case` for it in `src/jarvis/respond.js`.
3. `npm run train:jarvis && npm run test:jarvis`.
4. Check the "weakest intents" table the trainer prints. A new intent with poor
   recall is usually overlapping an existing one — look at the runner-up.

## Safety

Two intents can reach the control room: `report.file` and `sos.raise`. Neither
executes on classification. Both return a staged confirmation that the driver
has to answer, because a recogniser mishearing road noise as "there's been an
accident" must not be able to scramble a patrol unit on its own.

There are three gates in front of that:

1. **The wake phrase.** Ambient speech is never classified at all.
2. **`unknown` + the threshold.** ~90% of unrecognised speech is refused.
3. **The confirmation.** And in `slots.js`, deny beats affirm on a mixed answer
   ("ok no, cancel" is a no).

Do not remove one of these without replacing it.

## Always listening

The recogniser runs for the life of the app, not while a panel happens to be
open — hearing "hey Jarvis" is what opens the panel. Three consequences worth
knowing:

- **The first run still needs one tap.** No browser will start a microphone
  without a prior gesture. After the permission is granted, `useJarvis` checks
  the Permissions API on load and comes up listening on its own; Safari has no
  Permissions API for the microphone, so it needs the tap each install.
- **Jarvis hears itself.** With the mic open while it speaks, an answer
  containing "report" gets transcribed back in and run as a command — and two
  commands here reach the control room. `isSpeaking()` in `speech.js` drops
  anything recognised while it has the floor, plus a 700 ms tail for the
  recogniser's lag.
- **There is an off switch in Settings**, not only on the assistant's own mic
  button. A permanently open microphone that can only be turned off from inside
  the thing using it is not a real choice.

The waveform opens a *second* microphone stream (SpeechRecognition gives no
access to its audio), so it is mounted only while Jarvis is actually engaged —
idle wake-word listening costs one stream, not two.

## Known limits

- **English only.** The classifier is trained on English and the assistant
  replies in English, in all five app languages. Multilingual intent training
  needs a real corpus per language, not machine-translated seeds — for a
  feature that raises emergency alerts, guessing at Mizo phrasing would be
  worse than being honestly English-only.
- **Speech recognition may not be on-device.** The *model* here always is, but
  `SpeechRecognition` streams audio to a server on some browsers (desktop
  Chrome) and not others (Android Chrome, Safari), with no way to ask which.
  Typed input needs neither microphone nor signal, and every answer is computed
  from local state either way.
