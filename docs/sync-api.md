# Sync API

Account sync for the Open Record client. The server stores the sync data in its own
Postgres; Supabase is used for sign-in only.

Enabled when the server has `DATABASE_URL` set. `GET /app-config` then reports
`"sync": "server"`. Without it, `/sync/*` is not registered and the field is
`"sync": "supabase"` (the client keeps using Supabase directly).

## Authentication and limits

- Every `/sync/*` route requires `Authorization: Bearer <Supabase access token>`.
  Missing or invalid token: `401 {"error":"unauthorized"}`. The static owner token
  is refused with `403 {"error":"account-required"}`.
- The account is the verified JWT `sub`. Any user id in a body or query is ignored.
- Request order: the account check and the rate budget run first (before the body is
  read or parsed), then the body size, then the route.
- Rate limit per user: `SYNC_RATE_LIMIT_MAX` requests per minute (default 300). A
  first sync of 100k library rows is 200 pushes of 500, so the budget must cover a
  full push. Over the limit: `429 {"error":"too-many-requests"}` with a `Retry-After`
  header (seconds).
- `SYNC_RATE_LIMIT_MAX` is the only per-user cap on `/sync`. The global `RATE_LIMIT_MAX`
  (default 600 per minute) does not apply to `/sync` routes, so the two are independent.
- Body limits (larger bodies: `413 {"error":"payload-too-large"}`, checked before parsing):
  - `POST /sync/push`: 8 MiB
  - `POST /sync/stack`: 6 MiB (500 upserts at the 8 KiB track cap, plus small move/remove entries)
  - `POST /sync/play-counts/record`: 10 MiB (1000 plays with metadata at the column maxima)
  - Other routes: 1 MiB (the Fastify default)
- Approval gate (`REQUIRE_APPROVAL`): a user the gate refuses gets `403 {"error":"access-not-approved"}`
  on every `/sync` route, except `DELETE /sync/account-data` (see below).
- Malformed input: `400 {"error":"invalid-body","detail":"<what is wrong>"}`. The batch is
  checked before anything is written, so a malformed row changes nothing.
- Account quota refused: `422 {"error":"quota-exceeded","quota":"<name>","limit":<n>}`
  (see Quotas below).
- Server failure: `500 {"error":"internal-error"}`. No database detail is returned.

Timestamps are ISO 8601 strings (`2026-11-17T10:00:00.123Z`). Row fields use the same
snake_case names as the Supabase tables. Envelope keys are camelCase. `user_id` is
never returned.

## Cursors and incremental sync

Every stored row carries a server-side `synced_at` stamp. The server takes it with
`clock_timestamp()` after it has acquired the account's write lock, so time spent
waiting for the lock does not age the stamp. `updated_at` is the client's clock and is
only used for conflict resolution; it is never used as a sync cursor.

- `GET /sync/pull` and `GET /sync/exclusions` return a `cursor`: the server time at
  which the read snapshot was taken, in ISO format with milliseconds (the value is
  floored to the millisecond).
- Store the cursor after a successful pull. On the next pull, send
  `since = storedCursor - 60s`.
- The 60-second overlap covers writes whose commit lags their stamp by up to 60 s. A
  write that commits more than 60 s after its stamp can be missed by a pull that has
  already moved past it. Writes that commit within that window are caught by the overlap.
  Rows re-sent by the overlap are harmless because each apply is idempotent.
- `since` filters on `synced_at >= since`. Omit it for a full pull.

### Head

`GET /sync/head` returns the newest `synced_at` across library, playlists and import
sessions, so the client can skip a pull when nothing changed. It does not include play
counts or exclusions; use the pull and exclusions cursors for those.

Known gap: a write whose commit lags its stamp by more than 60 s, after a newer write has
already moved the head, can carry an older stamp than the client's cursor. A head-skip
can then miss it. Clients must run a pull on app start and periodically (not only when
the head moves).

Where the cursor is the newest stamp (the Supabase self-host path), a row committed late with a stamp at or below the cursor is only seen at the next real change, the 60 s-overlap pull, or the daily full pull.

## Quotas

Each account has these caps. Tombstones (`deleted_at` set) count toward them, because
they are stored rows.

| Quota name | Limit | Counts |
| --- | --- | --- |
| `libraryRows` | 100,000 | library rows |
| `playlists` | 500 | playlists |
| `playlistTracks` | 200,000 | track rows across all playlists |
| `importSessions` | 2,000 | import sessions |
| `importSessionTracks` | 200,000 | track ids across all import sessions |
| `playCounts` | 100,000 | distinct tracks with a play count (one row per track) |

A push over a quota returns `422 {"error":"quota-exceeded","quota":"<name>","limit":<n>}`.
Quota checks use the stored counts plus the rows in the push that would actually apply
(last-write-wins losers do not count). A play record counts only tracks not already stored
as new; a stored track keeps counting up even at the cap.

Partial apply: `/sync/push` applies its parts in order (library, playlists, import
sessions), each in its own transaction. A 422 on a later part leaves the earlier parts
stored. Each part is last-write-wins, so the client may retry the whole push after
freeing room (or after the cap is raised) without harm. Playlists are all-or-nothing
within one push: a refused playlist changes none of the playlists in that push.

## Routes

### `GET /sync/head`
Newest `synced_at` across library, playlists and import sessions (see Head above).

Response `200`: `{"updatedAt": "2026-11-17T10:00:00.000Z" | null}`

### `GET /sync/pull?since=<ISO>`
Rows with `synced_at >= since`. Omit `since` for a full pull. Deleted rows are included as
tombstones (`deleted_at` set). Full pulls are not paginated. The read is one
repeatable-read, read-only snapshot, so the rows and the `cursor` belong to the same view.

Response `200`:
```json
{
  "library": [ { "track_id", "provider_id", "title", "artist", "album", "year", "genre",
                 "duration_sec", "art_url", "isrc", "spotify_id", "source_site",
                 "source_url", "source_id", "saved", "saved_at", "updated_at", "deleted_at" } ],
  "playlists": [ { "id", "name", "visibility", "auto_download", "created_at", "updated_at", "deleted_at" } ],
  "playlistTracks": [ { "playlist_id", "position", "track_id", "added_at" } ],
  "importSessions": [ { "id", "kind", "label", "created_at", "added", "skipped", "failed",
                        "track_ids", "updated_at", "deleted_at" } ],
  "cursor": "2026-11-17T10:00:00.123Z"
}
```
`playlistTracks` follows the playlist: it is returned for playlists whose stamp is in
range. Deleted playlists have none.

### `POST /sync/push`
Body (all keys optional):
```json
{
  "library": [ { "track_id", "provider_id", "title", "artist", "album", "year", "genre",
                 "duration_sec", "art_url", "isrc", "spotify_id", "source_site",
                 "source_url", "source_id", "saved", "saved_at", "updated_at", "deleted_at" } ],
  "playlists": [ { "id", "name", "visibility", "auto_download", "created_at", "updated_at",
                   "deleted_at", "track_ids": ["..."], "added_at": ["ISO" | null] } ],
  "importSessions": [ { "id", "kind", "label", "created_at", "added", "skipped", "failed",
                        "track_ids", "updated_at", "deleted_at" } ]
}
```
Limits per request: 500 library rows, 100 playlists, 200 import sessions, 10,000 tracks per
playlist or session. Duplicate keys in one batch: the latest `updated_at` wins.

Conflict rules:
- Library and import sessions: applied when the incoming `updated_at` is greater than or
  equal to the stored one.
- Playlists: the whole playlist (rows and track list) is replaced only when the incoming
  `updated_at` is strictly greater than the stored one. Concurrent first writes of the
  same playlist are serialised: exactly one version wins and neither call fails.

An applied write sets `synced_at` to the server time. A losing write changes nothing,
including `synced_at`.

Response `200`: `{"playlists": [ { "id": "...", "applied": true | false } ]}`.
`applied: false` means the server already had a newer or equal version.

### `GET /sync/play-counts`
Response `200`: `{"playCounts": [ { "track_id", "count", "first_played_at", "last_played_at",
"provider_id", "title", "artist", "album", "year", "genre", "duration_sec", "art_url",
"isrc", "spotify_id", "source_site", "source_url", "source_id" } ]}`

### `POST /sync/play-counts/record`
Adds plays. Counts add up; metadata already stored is kept.
Body: `{"plays": [ { "track_id", "count", "at", "first", "track" } ]}` (max 1000; body up to 10 MiB).
- `count`: positive integer
- `at`: time of the last play, epoch milliseconds (number). Optional; defaults to now.
- `first`: time of the first play in this batch, epoch milliseconds (number). Optional.
- `track`: track metadata object (optional)

Times outside 2000-01-01 to 2100-01-01 are ignored (the server uses now).

Response `200`: `{"totals": [ { "track_id", "count", "first_played_at", "last_played_at" } ]}`
for the tracks in the request.

### `GET /sync/stack`
Response `200`: `{"stack": [ { "entry_id", "position", "track" } ]}`, ordered by position.

### `POST /sync/stack`
Body (all keys optional):
```json
{
  "upsert": [ { "entry_id": "...", "position": 0, "track": { } } ],
  "move":   [ { "entry_id": "...", "position": 3 } ],
  "remove": [ "entry_id" ]
}
```
Limits: 500 upserts, 2000 moves, 2000 removes per request (body up to 6 MiB).
`track` must be an object of at
most 8192 bytes; larger or non-object tracks are returned in `rejected` and not stored.

Order: removes, then upserts, then moves. The stack holds at most 500 entries.

- Success `200`: `{"rejected": ["entry_id", ...]}`
- Stack full `409`: `{"error":"stack_full","full":["entry_id", ...],"rejected":["entry_id", ...]}`.
  `full` lists the new entries that did not fit. The moves in that request were skipped, so
  retry them after freeing room.

### `GET /sync/exclusions?since=<ISO>`
Recent exclusions with `synced_at >= since`. The window is always applied: only exclusions
from the last 12 hours are returned, whatever `since` is.
Response `200`: `{"exclusions": [ { "track_id", "excluded_at" } ], "cursor": "<ISO>"}`
The `cursor` is taken from the same snapshot as the rows (see Cursors above).

### `POST /sync/exclusions`
Body: `{"exclusions": [ { "track_id", "at" } ]}` (max 2000), where `at` is epoch
milliseconds (number).
- Times are clamped to the range 2000-01-01 to 2100-01-01 and never after now.
- Entries older than 12 hours are dropped.
- Only the latest entry per track is kept, and at most 2000 entries are kept per user.
Response `204`.

### `DELETE /sync/account-data`
Deletes all sync data for the signed-in user. Response `204`.
This does not delete the Supabase auth user.

- Bypasses the approval gate (`skipGate`). A client that has deleted its Supabase account
  is no longer approved, so this route must still answer. The JWT is still verified and
  the delete is scoped to its `sub`.
- Takes the account lock first, then deletes. Re-running it is safe: a second call deletes
  nothing and still returns `204`.
- On a server **without** the approval gate, other devices with an unexpired JWT can write
  again after the delete and recreate rows for the account. Those writes stop when each
  device's JWT expires, or sooner if the gate refuses the account. Re-running the delete
  clears them, once those devices have signed out.

## Error summary

| Status | Body | When |
| --- | --- | --- |
| 400 | `{"error":"invalid-body","detail":"..."}` | Malformed or out-of-range input |
| 401 | `{"error":"unauthorized"}` | Missing or invalid token |
| 403 | `{"error":"account-required"}` | Static owner token used on `/sync` |
| 409 | `{"error":"stack_full","full":[],"rejected":[]}` | Stack cap reached (`/sync/stack` only) |
| 413 | `{"error":"payload-too-large"}` | Body over the route limit (see Authentication and limits) |
| 422 | `{"error":"quota-exceeded","quota":"<name>","limit":<n>}` | Account quota reached (see Quotas) |
| 403 | `{"error":"access-not-approved"}` | Approval gate refused the account (not on `DELETE /sync/account-data`) |
| 429 | `{"error":"too-many-requests"}` + `Retry-After` | Per-user rate limit (`SYNC_RATE_LIMIT_MAX`/min) |
| 500 | `{"error":"internal-error"}` | Server or database failure |
