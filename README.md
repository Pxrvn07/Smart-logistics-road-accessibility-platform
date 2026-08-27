# Smart Logistics & Road Accessibility Platform

Road-risk intelligence and essential-goods logistics for India's **North Eastern
Region** — Arunachal Pradesh, Assam, Manipur, Meghalaya, Mizoram, Nagaland,
Sikkim and Tripura.

The NER corridor is the hard case for logistics in India: single-carriageway
national highways cut into young, wet, seismically active hills, where one
landslide can sever a state's only supply line for days, and where the driver
carrying medicines to a relief point often has no mobile signal for an hour at
a time.

This platform does three things about that:

1. **Scores road risk before it becomes a road closure** — an XGBoost model over
   terrain, rainfall and a landslide inventory, per road segment.
2. **Gives a control room one live picture** of the network: risk, accessibility,
   incidents, vehicles and alert dispatch.
3. **Works in the driver's hands with no signal** — routes, road reports and
   one-tap SOS are all offline-first, queued locally, and relayed
   phone-to-phone when the network comes back.

---

## What it looks like

| | |
| --- | --- |
| **Operations dashboard** | Command Centre, Live Operations, Road / Route / Incident Intelligence, Alerts, Analytics — over a MapLibre view of the segment network |
| **Driver PWA** | Assigned route with risk-coloured segments, offline incident reporting with photos, hold-to-send SOS with live location sharing, simulated mesh relay, five languages |
| **J.A.R.V.I.S.** | A voice assistant in the driver app whose language model runs *on the device* — 53 KB of weights, no API key, works with no signal |

---

## Architecture

```
                    ┌──────────────────────────┐
                    │   ml/  ·  risk + routing │
                    │  XGBoost · landslide     │
                    │  inventory · weather     │
                    └────────────┬─────────────┘
                                 │  scores segments
                    ┌────────────▼─────────────┐
   dashboard/ ─────▶│  backend/  ·  FastAPI    │◀───── Driver PWA/
   React+MapLibre   │  PostGIS · Redis · WS    │       React PWA
   :3000            └──────────────────────────┘       :3001
                                 :8000
```

Four components, four owners, one shared contract in `mock-data/`.

| Folder | Stack | Role |
| --- | --- | --- |
| `backend/` | FastAPI, SQLAlchemy, GeoAlchemy2, PostGIS, Redis | API, spatial queries, alert dispatch, WebSocket vehicle sim |
| `ml/` | XGBoost, scikit-learn, OSMnx | Risk model, landslide inventory, weather, safest-route scoring |
| `dashboard/` | React 19, TypeScript, Vite, MapLibre GL | Operations centre |
| `Driver PWA/driver-app/` | React, Vite, Leaflet, Dexie, i18next, Workbox | Offline-first driver app |
| `mock-data/` | JSON | **The API contract.** Shared, owned by everyone |

---

## Quick start

Requires Docker, Node 18+ and Python 3.11+.

```bash
git clone https://github.com/Pxrvn07/Smart-logistics-road-accessibility-platform.git
cd Smart-logistics-road-accessibility-platform
```

**1. Backend, database and cache**

```bash
cd backend && docker compose up -d --build
```

Brings up PostGIS, Redis and the API on `http://localhost:8000`. It seeds a
deterministic NER dataset on first run, and falls back to an in-memory seed if
PostGIS is unreachable, so the API is never the thing blocking you.

Check it: `curl localhost:8000/health` · docs at `localhost:8000/docs`

**2. Operations dashboard**

```bash
cd dashboard && npm install && npm run dev     # localhost:3000
```

**3. Driver app**

```bash
cd "Driver PWA/driver-app" && npm install && npm run dev   # localhost:3001
```

Open the driver app in two browser tabs to watch a report relay between mesh
nodes.

### Running without a backend

Both frontends read one variable. Point it at the fixtures and they run
standalone:

```bash
echo "VITE_API_URL=/mock-data" > .env
```

---

## Ports

Fixed — four people build against them.

| Service | Port |
| --- | --- |
| backend | 8000 |
| dashboard | 3000 |
| driver-app | 3001 |
| PostGIS | 5432 |
| Redis | 6379 |

---

## The contract

`mock-data/` holds realistically-shaped JSON with real NER coordinates. **Those
files are the API contract** — the field names and types there are exactly what
the backend returns.

- `segments.json` — `id`, `name`, `risk` (0–1), `accessibility` (0–100), `status`, `geometry`
- `routes.json` — `id`, `origin`, `destination`, `chosen`, `eta_min`, `delay_min`, `risk`, `segments[]`
- `reports.json` — `event_id`, `type`, `lat`, `lng`, `timestamp`, `photo`, `vehicle_id`, `state`
- `alerts.json` — `id`, `event`, `severity`, `recipients[]`, `lang`, `status`

Changing a field name or type breaks the other three components. Update
`mock-data/` first, tell everyone, then change code. `mock-data/README.md` has
the full `status` vocabularies and the rule.

---

## Notable engineering

**The risk model isn't a heuristic.** `ml/` trains XGBoost over terrain,
rainfall and an 861-record landslide inventory. Held out: ROC-AUC **0.894**,
PR-AUC **0.721**, Brier **0.083** against a 17.3% base rate — metrics in
`ml/metrics.json`, and `ml/explain.py` gives per-segment feature attribution so
a control-room decision can be justified.

**The driver app assumes the network is missing.** Reports are written to
IndexedDB first and uploaded when possible; an SOS raised with no signal is
queued, not lost; the last route is cached so the app opens usefully in a
valley. A simulated Bluetooth-style mesh relays a report through a peer that
still has coverage. Honest about itself: the mesh screen says out loud that it
is a coordinated simulation and real BLE mesh is Phase 2.

**J.A.R.V.I.S. runs on the device.** Say *"hey Jarvis"* and ask for a briefing,
your ETA, route risk, or to file a landslide report. The intent model is a
25-class classifier over word and character n-grams, trained in
`Driver PWA/driver-app/model/train_intents.py` and shipped as 53 KB of int8
weights — 97.9% held-out accuracy, ~90% of non-commands correctly refused.

No inference service and no API key, because a driver in a dead zone cannot
call one. A generative model was the wrong tool here twice over: the smallest
useful one is orders of magnitude larger than this entire app, and it would
still have to be constrained back to these same commands before anything it
said could be safely acted on. Filing a report and raising an SOS both require
an explicit confirmation — a recogniser mishearing road noise must not be able
to scramble a patrol unit.

**Five languages.** English, Assamese, Bengali, Nepali and Mizo. The assistant
itself is English-only for now, and says so rather than pretending.

---

## Tests

```bash
cd backend && pytest                              # 75 API + contract tests
cd ml && pytest                                   # model and routing
cd "Driver PWA/driver-app" && npm run test:jarvis  # 22 model-parity tests
```

The assistant's feature extractor exists twice — once in Python for training,
once in JavaScript for inference. Drift between them is silent, so the trainer
exports fixtures recording exactly what Python computed and the JS suite
asserts it reproduces them.

---

## Repository layout

```
backend/          FastAPI + PostGIS API          (Dockerfile, compose, tests)
ml/               risk model, routing, weather   (train_risk.py, metrics.json)
dashboard/        React + MapLibre ops UI
Driver PWA/
  driver-app/     React PWA
    model/        J.A.R.V.I.S. training + corpus
    src/jarvis/   on-device assistant runtime
mock-data/        the shared API contract
docker-compose.yml
```

## Working in this repo

Each component has one owner and its own `README.md`. Stay in your folder;
`mock-data/` and the root `docker-compose.yml` belong to everyone, so announce
changes there first.

Copy `.env.example` to `.env` in your folder before starting — real `.env` files
are gitignored because each developer points at a different backend.
