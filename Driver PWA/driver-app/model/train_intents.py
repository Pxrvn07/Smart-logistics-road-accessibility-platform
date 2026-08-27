#!/usr/bin/env python3
"""Train the J.A.R.V.I.S. intent model and export it for the browser.

    python3 model/train_intents.py

Writes src/jarvis/model.json — a quantised multinomial logistic-regression
classifier over word and character n-grams. No inference service, no API key,
no network at runtime: the whole model ships in the bundle and runs on the
device, which is the only thing that works in a valley with no signal.

Why this model and not an LLM in the browser: the smallest useful generative
model is two to three orders of magnitude larger than this entire app, needs
WebGPU, and would still have to be constrained down to these same commands to
be safe to act on. A classifier over a closed command set is both the smaller
and the *more correct* tool - it cannot invent an instruction the app can't
carry out, and it is deterministic, which matters when one of the intents
raises an emergency alert.

The featuriser here is mirrored byte-for-byte in src/jarvis/featurize.js.
Parity fixtures are exported alongside the weights and asserted by the JS
tests, because a silent drift between the two would degrade accuracy in a way
that is very hard to notice by hand.
"""
from __future__ import annotations

import os

# Must precede the numpy import. Multithreaded BLAS sums in whatever order the
# threads finish, so the same fit produces coefficients that differ in the last
# few bits between runs — enough to change which weights land on either side of
# an int8 boundary and give a different model.js from identical inputs. A
# model artifact should be reproducible from its seed; this costs a second.
for _var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_var, "1")

import base64
import json
import random
import re
from collections import Counter
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import train_test_split

from corpus import (
    ASR_CONFUSIONS,
    HOLDOUT_CHATTER,
    INTENTS,
    OUT_OF_DOMAIN,
    PREFIXES,
    SUFFIXES,
    WAKE_LEFTOVERS,
)

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / "src" / "jarvis" / "model.js"

SEED = 20260827
CHAR_NGRAM = 4
MIN_DF_WORD = 2
MIN_DF_CHAR = 3
AUGMENT_PER_UTTERANCE = 14

# Features kept after pruning by weight magnitude. The full vocabulary scores
# 0.2pp better and costs four times the bytes; this app is loaded over 2G, so
# 1200 is where the curve stops paying for itself. See the sweep in the README.
MAX_FEATURES = 1200

# Chatter is a class, not just a low score. Thresholding alone let 20% of
# non-commands through as real intents; giving the model somewhere to put them
# takes that to 10% on chatter it has never seen.
UNKNOWN = "unknown"


# --------------------------------------------------------------------------
# Featuriser. Keep in lockstep with src/jarvis/featurize.js.
# --------------------------------------------------------------------------
_NON_ALNUM = re.compile(r"[^a-z0-9]+")


def normalize(text: str) -> str:
    return _NON_ALNUM.sub(" ", text.lower()).strip()


def features(text: str) -> list[str]:
    """Word unigrams + bigrams, plus character 4-grams over the padded string.

    Character n-grams are what make this robust to the recogniser mangling a
    word: "landslide" heard as "land slide" or "landslides" still shares most
    of its character grams with the trained form, where the word features
    would miss entirely.
    """
    norm = normalize(text)
    if not norm:
        return []
    out: list[str] = []
    words = norm.split(" ")
    for w in words:
        out.append("w:" + w)
    for a, b in zip(words, words[1:]):
        out.append("w:" + a + "_" + b)
    padded = " " + norm + " "
    for i in range(len(padded) - CHAR_NGRAM + 1):
        out.append("c:" + padded[i : i + CHAR_NGRAM])
    return out


# --------------------------------------------------------------------------
# Augmentation: turn the hand-written seeds into speech-shaped variety.
# --------------------------------------------------------------------------
def augment(text: str, rng: random.Random) -> str:
    out = text
    for word, alts in ASR_CONFUSIONS.items():
        if word in out and rng.random() < 0.3:
            out = out.replace(word, rng.choice(alts))
    out = rng.choice(WAKE_LEFTOVERS) + rng.choice(PREFIXES) + out + rng.choice(SUFFIXES)
    words = out.split()
    # Drop a word occasionally: recognisers swallow them, and a model that
    # needs every word is a model that fails in a noisy cab.
    if len(words) > 3 and rng.random() < 0.18:
        words.pop(rng.randrange(len(words)))
    return " ".join(words)


def build_dataset(rng: random.Random) -> tuple[list[str], list[str]]:
    texts: list[str] = []
    labels: list[str] = []
    for intent, seeds in list(INTENTS.items()) + [(UNKNOWN, OUT_OF_DOMAIN)]:
        for seed in seeds:
            texts.append(seed)
            labels.append(intent)
            for _ in range(AUGMENT_PER_UTTERANCE):
                texts.append(augment(seed, rng))
                labels.append(intent)
    return texts, labels


def build_vocab(texts: list[str]) -> dict[str, int]:
    df: Counter[str] = Counter()
    for text in texts:
        for feat in set(features(text)):
            df[feat] += 1
    # Sorted, not insertion-ordered. The document-frequency counter is filled by
    # iterating `set(features(text))`, and Python randomises string hashing per
    # process — so insertion order, and therefore every feature index, every
    # weight and every exported fixture, differed on each run from identical
    # inputs. Sorting makes the artifact reproducible from the seed alone.
    kept = [
        feat
        for feat, count in df.items()
        if count >= (MIN_DF_WORD if feat.startswith("w:") else MIN_DF_CHAR)
    ]
    return {feat: i for i, feat in enumerate(sorted(kept))}


def vectorize(texts: list[str], vocab: dict[str, int]) -> np.ndarray:
    """Binary presence, L2-normalised — the same two lines as the JS runtime."""
    X = np.zeros((len(texts), len(vocab)), dtype=np.float32)
    for row, text in enumerate(texts):
        idx = {vocab[f] for f in features(text) if f in vocab}
        if not idx:
            continue
        X[row, list(idx)] = 1.0 / np.sqrt(len(idx))
    return X


def fit(X, y):
    return LogisticRegression(C=12.0, max_iter=3000, random_state=SEED).fit(X, y)


def main() -> None:
    rng = random.Random(SEED)
    np.random.seed(SEED)

    texts, labels = build_dataset(rng)
    print(f"utterances: {len(texts)} across {len(INTENTS)} intents + {UNKNOWN}")

    tr_txt, te_txt, y_tr, y_te = train_test_split(
        texts, labels, test_size=0.2, random_state=SEED, stratify=labels
    )

    # Vocabulary from the training split only. Building it over everything
    # would leak the test set's vocabulary into the model and flatter the score.
    full_vocab = build_vocab(tr_txt)

    # Pass 1 exists only to rank features; pass 2 is the model we ship.
    ranker = fit(vectorize(tr_txt, full_vocab), y_tr)
    importance = np.linalg.norm(ranker.coef_, axis=0)
    inv_full = [""] * len(full_vocab)
    for feat, i in full_vocab.items():
        inv_full[i] = feat
    # kind="stable": ties in importance are common among the character grams,
    # and quicksort orders them arbitrarily from run to run — which selects a
    # slightly different 1200 features each time and makes the reported metrics
    # wander. A model artifact should be reproducible from a seed.
    keep = sorted(np.argsort(-importance, kind="stable")[:MAX_FEATURES])
    vocab = {inv_full[i]: n for n, i in enumerate(keep)}
    print(f"features: {len(full_vocab)} -> {len(vocab)} after pruning")

    X_tr = vectorize(tr_txt, vocab)
    X_te = vectorize(te_txt, vocab)
    clf = fit(X_tr, y_tr)

    y_te_arr = np.array(y_te)
    preds = clf.predict(X_te)
    cmd = y_te_arr != UNKNOWN
    cmd_acc = float((preds[cmd] == y_te_arr[cmd]).mean())
    print(f"accuracy: train {clf.score(X_tr, y_tr):.4f}  held-out commands {cmd_acc:.4f}")

    print("\nweakest intents (held-out recall):")
    rows = []
    for intent in sorted(INTENTS):
        mask = y_te_arr == intent
        if mask.sum():
            rows.append((float((preds[mask] == intent).mean()), int(mask.sum()), intent))
    for recall, n, intent in sorted(rows)[:6]:
        print(f"  {recall:.3f}  n={n:<4} {intent}")

    # ---- rejection --------------------------------------------------------
    # Two ways to refuse: the model predicts `unknown`, or its best score is
    # too low. Threshold comes from the command distribution; the honest test
    # is chatter the calibration never saw.
    in_conf = clf.predict_proba(X_te[cmd]).max(axis=1)
    threshold = float(np.percentile(in_conf, 5))

    held = vectorize([normalize(t) for t in HOLDOUT_CHATTER], vocab)
    probs = clf.predict_proba(held)
    refused = (clf.classes_[probs.argmax(axis=1)] == UNKNOWN) | (probs.max(axis=1) < threshold)
    kept = float((in_conf >= threshold).mean())
    rejected = float(refused.mean())
    print(
        f"\nthreshold {threshold:.3f} -> keeps {kept:.1%} of commands, "
        f"refuses {rejected:.1%} of unseen chatter"
    )

    # ---- export -----------------------------------------------------------
    classes = list(clf.classes_)
    W = clf.coef_.T.astype(np.float32)  # [n_features, n_classes]
    scale = float(np.abs(W).max()) / 127.0
    Wq = np.clip(np.round(W / scale), -127, 127).astype(np.int8)

    # Quantisation must not change what the model decides. Anything above a
    # handful of flips means int8 is too coarse and this should go to int16.
    approx = X_te @ (Wq.astype(np.float32) * scale) + clf.intercept_
    flips = int((np.array(classes)[approx.argmax(axis=1)] != preds).sum())
    print(f"int8 quantisation flips {flips}/{len(preds)} held-out predictions")
    assert flips / len(preds) < 0.005, "int8 quantisation is losing too much"

    inv = [""] * len(vocab)
    for feat, i in vocab.items():
        inv[i] = feat

    # Parity fixtures: the JS featuriser must produce these exact indices, and
    # the JS classifier these exact intents. Asserted by src/jarvis/parity.test.js.
    fixtures = []
    for probe in [
        "whats my eta",
        "report a landslide up ahead",
        "hey send an s o s",
        "how many peers are in range",
        "switch to bengali please",
        "the tea was too sweet",
    ]:
        vec = vectorize([probe], vocab)
        p = clf.predict_proba(vec)[0]
        fixtures.append(
            {
                "text": probe,
                "indices": sorted({vocab[f] for f in features(probe) if f in vocab}),
                "intent": classes[int(p.argmax())],
                "confidence": round(float(p.max()), 4),
            }
        )

    model = {
        "version": 1,
        "trained": "2026-08-27",
        "classes": classes,
        "vocab": inv,
        "scale": scale,
        "weights_i8_b64": base64.b64encode(Wq.tobytes()).decode("ascii"),
        "intercepts": [round(float(v), 6) for v in clf.intercept_],
        "threshold": round(threshold, 4),
        "metrics": {
            "held_out_command_accuracy": round(cmd_acc, 4),
            "commands_kept": round(kept, 4),
            "unseen_chatter_refused": round(rejected, 4),
            "utterances": len(texts),
            "features": len(vocab),
        },
        "fixtures": fixtures,
    }

    # A .js module rather than .json on purpose. Vite's dev server rewrites a
    # JSON import into a JS module, which makes `import(..., {with:{type:
    # "json"}})` fail in dev while working in a production build - the worst
    # possible split. A plain module imports identically in dev, in a build,
    # and in node for the parity test.
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        "// Generated by model/train_intents.py - do not edit by hand.\n"
        "// Retrain with: python3 model/train_intents.py\n"
        "export default " + json.dumps(model, separators=(",", ":")) + "\n"
    )
    print(f"\nwrote {OUT.relative_to(HERE.parent)}  ({OUT.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
