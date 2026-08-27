# mock-data — shared, owned by everyone

Fake but realistically-shaped JSON that both frontends build against before the
API exists. These files ARE the API contract.

- `segments.json` — road segments: `id`, `name`, `risk` (0–1),
  `accessibility` (0–100), `status`, `geometry` (GeoJSON LineString)
- `routes.json` — `id`, `origin`, `destination`, `chosen`, `eta_min`,
  `delay_min`, `risk`, `segments[]`
- `reports.json` — `event_id`, `type`, `lat`, `lng`, `timestamp`, `photo`,
  `vehicle_id`, `state`
- `alerts.json` — `id`, `event`, `severity`, `recipients[]`, `lang`, `status`

### `alerts.status` — the full vocabulary

`GET /alerts` validates the list as a whole, so a status outside this set does
not degrade one row: it fails the entire response and the dashboard's alert
feed goes dark. Anything added here must be added to `AlertStatus` in
`backend/app/schemas.py` at the same time.

| status | meaning |
| --- | --- |
| `pending` | raised, not yet dispatched |
| `sent` | dispatched to recipients |
| `acknowledged` | a recipient confirmed it |
| `failed` | dispatch failed |
| `stood_down` | the crew cancelled their own SOS — closed, `active: false` |

The driver app speaks its own dialect on `POST /api/alerts` (`raised`,
`delivered`, `stood_down`) which the compat layer maps to the above. Posting the
same `id` twice updates that alert rather than raising a second one, because the
app re-sends on stand-down and on every reconnect retry.

## Rule
This is the one folder that is not owned by a single person, so changes here
break other people. Changing a field name or type needs agreement from all
four — announce it, then update this folder first and the code after.
