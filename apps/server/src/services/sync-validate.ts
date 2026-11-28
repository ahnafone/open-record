import {
  SYNC_LIMITS,
  iso,
  latestPerKey,
  libraryRowProblem,
  sessionRowProblem,
  type ImportSessionRow,
  type LibraryRow,
  type PlaylistPush,
  type StackRow,
} from './sync-rows';
import type { StackChange } from './sync-store';

/** A request body or query that breaks the API contract. Routes answer 400. */
export class SyncInputError extends Error {}

type Obj = Record<string, unknown>;

const fail = (detail: string): never => {
  throw new SyncInputError(detail);
};

function obj(value: unknown, what: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(`${what} must be an object`);
  }
  return value as Obj;
}

/** Array of at most `max` items; absent means empty. Other types and longer arrays are a 400. */
export function arrayOf(value: unknown, what: string, max: number): unknown[] {
  return list(value, what, max);
}

/** Array of at most `max` items; absent means empty. */
function list(value: unknown, what: string, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return fail(`${what} must be an array`);
  if (value.length > max) return fail(`${what} allows at most ${max} items`);
  return value;
}

function str(value: unknown, what: string, min: number, max: number): string {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    return fail(`${what} must be a string of ${min}-${max} characters`);
  }
  return value;
}

function optStr(value: unknown, what: string, min: number, max: number): string | null {
  if (value === undefined || value === null) return null;
  return str(value, what, min, max);
}

/** ISO-8601 time (any form Date.parse accepts), stored in canonical form. */
function time(value: unknown, what: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    return fail(`${what} must be an ISO-8601 time`);
  }
  return iso(Date.parse(value));
}

function optTime(value: unknown, what: string): string | null {
  if (value === undefined || value === null) return null;
  return time(value, what);
}

function int(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return fail(`${what} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optInt(value: unknown, what: string, min: number, max: number): number | null {
  if (value === undefined || value === null) return null;
  return int(value, what, min, max);
}

const INT_MAX = 2_147_483_647;

/** Library row from a client push. Metadata columns follow the table's checks. */
export function parseLibraryRow(value: unknown): LibraryRow {
  const r = obj(value, 'library row');
  const row: LibraryRow = {
    track_id: str(r['track_id'], 'track_id', 1, 512),
    provider_id: optStr(r['provider_id'], 'provider_id', 1, 64),
    title: optStr(r['title'], 'title', 0, 500),
    artist: optStr(r['artist'], 'artist', 0, 500),
    album: optStr(r['album'], 'album', 0, 500),
    year: optInt(r['year'], 'year', 0, 9999),
    genre: optStr(r['genre'], 'genre', 0, 100),
    duration_sec: optInt(r['duration_sec'], 'duration_sec', 0, INT_MAX),
    art_url: optStr(r['art_url'], 'art_url', 0, 2048),
    isrc: optStr(r['isrc'], 'isrc', 0, 32),
    spotify_id: optStr(r['spotify_id'], 'spotify_id', 0, 64),
    source_site: optStr(r['source_site'], 'source_site', 0, 64),
    source_url: optStr(r['source_url'], 'source_url', 0, 4096),
    source_id: optStr(r['source_id'], 'source_id', 0, 512),
    saved: r['saved'] === undefined ? false : r['saved'] === true,
    saved_at: optTime(r['saved_at'], 'saved_at'),
    updated_at: time(r['updated_at'], 'updated_at'),
    deleted_at: optTime(r['deleted_at'], 'deleted_at'),
  };
  if (typeof r['saved'] !== 'boolean' && r['saved'] !== undefined) fail('saved must be a boolean');
  const problem = libraryRowProblem(row);
  if (problem) fail(problem);
  return row;
}

function trackIds(value: unknown, what: string, max: number): string[] {
  return list(value, what, max).map((id) => str(id, `${what} item`, 1, 512));
}

/** Playlist push: the row plus its full ordered track list (replace-all). */
export function parsePlaylist(value: unknown): PlaylistPush {
  const r = obj(value, 'playlist');
  const raw: unknown = r['visibility'] ?? 'private';
  if (raw !== 'private' && raw !== 'public') {
    fail("visibility must be 'private' or 'public'");
  }
  const visibility = raw as 'private' | 'public';
  const trackId = trackIds(r['track_ids'], 'track_ids', SYNC_LIMITS.playlistTracks);
  const addedAt = list(r['added_at'], 'added_at', SYNC_LIMITS.playlistTracks).map((t, i) =>
    optTime(t, `added_at[${i}]`),
  );
  if (addedAt.length > trackId.length) fail('added_at is longer than track_ids');
  if (r['auto_download'] !== undefined && typeof r['auto_download'] !== 'boolean') {
    fail('auto_download must be a boolean');
  }
  return {
    id: str(r['id'], 'id', 1, 128),
    name: str(r['name'], 'name', 1, 200),
    visibility,
    auto_download: r['auto_download'] === true,
    created_at: time(r['created_at'], 'created_at'),
    updated_at: time(r['updated_at'], 'updated_at'),
    deleted_at: optTime(r['deleted_at'], 'deleted_at'),
    track_ids: trackId,
    added_at: trackId.map((_, i) => addedAt[i] ?? null),
  };
}

const KINDS = ['files', 'spotify', 'youtube'] as const;

/** Import session row from a client push. */
export function parseImportSession(value: unknown): ImportSessionRow {
  const r = obj(value, 'import session');
  const kind = r['kind'] ?? null;
  if (kind !== null && !(KINDS as readonly unknown[]).includes(kind)) {
    fail("kind must be 'files', 'spotify', 'youtube' or null");
  }
  const row: ImportSessionRow = {
    id: str(r['id'], 'id', 1, 128),
    kind: kind as ImportSessionRow['kind'],
    label: optStr(r['label'], 'label', 1, 300),
    created_at: time(r['created_at'], 'created_at'),
    added: int(r['added'] ?? 0, 'added', 0, INT_MAX),
    skipped: int(r['skipped'] ?? 0, 'skipped', 0, INT_MAX),
    failed: int(r['failed'] ?? 0, 'failed', 0, INT_MAX),
    track_ids: trackIds(r['track_ids'], 'track_ids', SYNC_LIMITS.sessionTracks),
    updated_at: time(r['updated_at'], 'updated_at'),
    deleted_at: optTime(r['deleted_at'], 'deleted_at'),
  };
  const problem = sessionRowProblem(row);
  if (problem) fail(problem);
  return row;
}

/**
 * Stack write. Shape errors (no entry id, bad position) are a 400. An entry
 * whose track is not a JSON object or is over the size limit is reported back
 * as `rejected`, the way the Supabase client saw it.
 */
export function parseStackChange(value: Obj): { change: StackChange; rejected: string[] } {
  const rejected = new Set<string>();
  const upsert: StackRow[] = [];
  for (const item of list(value['upsert'], 'upsert', SYNC_LIMITS.stackUpsertPerPush)) {
    const r = obj(item, 'upsert entry');
    const entryId = str(r['entry_id'], 'entry_id', 1, 64);
    const position = int(r['position'], 'position', 0, 2_000_000_000);
    const track = r['track'];
    const isObject = typeof track === 'object' && track !== null && !Array.isArray(track);
    if (!isObject || Buffer.byteLength(JSON.stringify(track)) > SYNC_LIMITS.stackTrackBytes) {
      rejected.add(entryId);
      continue;
    }
    upsert.push({ entry_id: entryId, position, track: track as Obj });
  }
  const move = list(value['move'], 'move', SYNC_LIMITS.stackMovesPerPush).map((item) => {
    const r = obj(item, 'move entry');
    return {
      entry_id: str(r['entry_id'], 'entry_id', 1, 64),
      position: int(r['position'], 'position', 0, 2_000_000_000),
    };
  });
  const remove = list(value['remove'], 'remove', SYNC_LIMITS.stackRemovesPerPush).map((id) =>
    str(id, 'remove item', 1, 64),
  );
  // The later upsert of one entry wins, as a sequential apply would.
  const change: StackChange = {
    upsert: latestPerKey(upsert, (r) => r.entry_id, () => 0),
    move,
    remove,
  };
  return { change, rejected: [...rejected] };
}

/** Optional ISO-8601 query value, canonical; absent means null. */
export function optionalTime(value: unknown, what: string): string | null {
  if (value === undefined) return null;
  return time(value, what);
}
