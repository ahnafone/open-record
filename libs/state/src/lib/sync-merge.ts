import type { Track } from '@open-record/models';
import type { SyncImportSession, SyncPlaylist, SyncTrack } from './ports';
import { remoteArtUrl, remoteHttpUrl } from './remote-url';

/**
 * Pure account-sync logic (no Angular, no I/O): local change detection,
 * last-write-wins merge and the Track <-> SyncTrack projection.
 *
 * Local records carry no clocks of their own (except playlists), so a small
 * ledger remembers, per synced id, a hash of the content last agreed with the
 * cloud and its clock. A changed hash means "changed here since"; an id in the
 * ledger that is gone locally means "deleted here" (a tombstone).
 */

/** Ledger entry: content hash (`''` for a tombstone), updatedAt, deletedAt. */
export interface SyncLedgerEntry {
  h: string;
  u: number;
  d?: number;
}

/** Persisted under `SETTINGS_KEYS.syncState`. Ids, hashes, clocks and cursors only. */
export interface SyncLedger {
  v: 1;
  userId: string;
  /**
   * The cloud copy the entries agree with: `supabase` or `server:<url>` (see
   * `SyncPort.backend`). Absent in ledgers written before backends existed,
   * which were all Supabase.
   */
  backend?: string;
  lastSyncedAt?: number;
  /** When the last full pull (every cloud row) finished. Absent in older ledgers. */
  lastFullPullAt?: number;
  /**
   * The cloud's change cursor (ISO) from the last successful pull. Incremental
   * pulls start 60 s before it. Absent until a pull reports one.
   */
  remoteCursor?: string;
  library: Record<string, SyncLedgerEntry>;
  playlists: Record<string, SyncLedgerEntry>;
  /** Import-history sessions (absent in ledgers written before they synced). */
  importSessions?: Record<string, SyncLedgerEntry>;
}

/** A record with a sync clock; `deletedAt` marks a tombstone. */
export interface Clocked {
  updatedAt: number;
  deletedAt?: number;
}

export function emptyLedger(userId: string, backend: string): SyncLedger {
  return { v: 1, userId, backend, library: {}, playlists: {}, importSessions: {} };
}

/** Reads a stored ledger, or null when absent or malformed. */
export function readLedger(raw: unknown): SyncLedger | null {
  const v = raw as Partial<SyncLedger> | null;
  if (
    !v ||
    v.v !== 1 ||
    typeof v.userId !== 'string' ||
    typeof v.library !== 'object' ||
    typeof v.playlists !== 'object' ||
    !v.library ||
    !v.playlists
  )
    return null;
  const out = { ...(v as SyncLedger) };
  // Optional fields from newer builds: keep only well-formed values (a bad
  // cursor would make `new Date(...)` throw on every pass).
  if (typeof out.backend !== 'string') delete out.backend;
  if (typeof out.remoteCursor !== 'string' || !Number.isFinite(Date.parse(out.remoteCursor)))
    delete out.remoteCursor;
  return out;
}

/** Stable JSON (sorted keys, undefined dropped) for hashing. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Short content hash (FNV-1a, 32 bit, plus length). */
export function contentHash(value: unknown): string {
  const text = stable(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(36)}.${text.length.toString(36)}`;
}

/**
 * Give local records clocks. `current` maps id -> content (what would sync).
 * - unchanged since the last sync: the ledger clock;
 * - changed (or re-added after a delete): `now`;
 * - never synced: `clockOf(content)` when the record has its own clock
 *   (playlists), else `now`, or 0 on the account's first sync so the cloud
 *   copy wins a conflict there;
 * - in the ledger but gone locally: a tombstone at `now`.
 * A change or tombstone is always stamped after the clock it was last agreed
 * at, so one made within the same millisecond still wins.
 */
export function stampLocal<C>(
  current: ReadonlyMap<string, C>,
  ledger: Readonly<Record<string, SyncLedgerEntry>>,
  now: number,
  options: { firstSync: boolean; clockOf?: (content: C) => number },
): Map<string, Clocked & { content?: C }> {
  const out = new Map<string, Clocked & { content?: C }>();
  for (const [id, content] of current) {
    const entry = ledger[id];
    const h = contentHash(content);
    let updatedAt: number;
    if (options.clockOf) updatedAt = options.clockOf(content);
    else if (entry && !entry.d && entry.h === h) updatedAt = entry.u;
    else if (entry) updatedAt = Math.max(now, entry.u + 1);
    else if (!options.firstSync) updatedAt = now;
    else updatedAt = 0;
    out.set(id, { content, updatedAt });
  }
  for (const [id, entry] of Object.entries(ledger)) {
    if (out.has(id)) continue;
    const at = Math.max(now, entry.u + 1);
    out.set(
      id,
      entry.d
        ? { updatedAt: entry.u, deletedAt: entry.d }
        : { updatedAt: at, deletedAt: at },
    );
  }
  return out;
}

export interface MergeResult<T> {
  /** Local records newer than the cloud (or missing there): upload. */
  push: T[];
  /** Cloud records newer than this device (or missing here): apply locally. */
  apply: T[];
}

export interface MergeOptions {
  /**
   * The remote map came from a partial pull. Rows absent from it are unchanged
   * since the clock `agreed` holds for them (the ledger), not deleted and not
   * unknown. An id with no agreed clock was never synced: the cloud lacks it.
   */
  partial?: { agreed: ReadonlyMap<string, Clocked> };
}

/** Clocks the cloud is known to hold, from a ledger's entries. */
export function agreedClocks(
  entries: Readonly<Record<string, SyncLedgerEntry>> | undefined,
): Map<string, Clocked> {
  return new Map(
    Object.entries(entries ?? {}).map(([id, e]) => [
      id,
      e.d ? { updatedAt: e.u, deletedAt: e.d } : { updatedAt: e.u },
    ]),
  );
}

/**
 * Last-write-wins merge by `updatedAt`. On a tie the cloud copy wins unless
 * `same` says the contents already agree. Tombstones the other side never had
 * are neither pushed nor applied (there is nothing to delete).
 */
export function mergeRecords<T extends Clocked>(
  local: ReadonlyMap<string, T>,
  remote: ReadonlyMap<string, T>,
  same: (a: T, b: T) => boolean,
  options: MergeOptions = {},
): MergeResult<T> {
  const push: T[] = [];
  const apply: T[] = [];
  for (const [id, l] of local) {
    const r = remote.get(id);
    if (!r) {
      if (options.partial) {
        // Unchanged in the cloud since the agreed clock: only a newer local
        // change (a record or a tombstone) goes up.
        const agreed = options.partial.agreed.get(id);
        if (agreed ? l.updatedAt > agreed.updatedAt : !l.deletedAt) push.push(l);
      } else if (!l.deletedAt) push.push(l);
    } else if (l.updatedAt > r.updatedAt) {
      push.push(l);
    } else if (r.updatedAt > l.updatedAt || !same(l, r)) {
      apply.push(r);
    }
  }
  for (const [id, r] of remote) {
    if (!local.has(id) && !r.deletedAt) apply.push(r);
  }
  return { push, apply };
}

// ---- Track projection -------------------------------------------------------

/**
 * The synced subset of a track: identity and display metadata only. Never
 * device paths (`sourceFile`, `coverPath`), sizes or raw provider payloads.
 */
export function toSyncTrack(t: Track): SyncTrack {
  const out: SyncTrack = {
    id: t.id,
    providerId: t.providerId,
    title: t.title,
    artist: t.artist,
  };
  if (t.album) out.album = t.album;
  if (t.year !== undefined) out.year = t.year;
  if (t.genre) out.genre = t.genre;
  if (t.durationSec !== undefined) out.durationSec = Math.round(t.durationSec);
  if (t.artUrl && /^https?:\/\//i.test(t.artUrl)) out.artUrl = t.artUrl;
  if (t.isrc) out.isrc = t.isrc;
  if (t.external?.spotifyId) out.spotifyId = t.external.spotifyId;
  if (t.source?.url) {
    out.sourceUrl = t.source.url;
    if (t.source.site) out.sourceSite = t.source.site;
    if (t.source.id) out.sourceId = t.source.id;
  }
  return out;
}

/**
 * Budget for one synced track as JSON, well under the cloud row limit
 * (`stack_entries.track` is capped at 8192 bytes by `pg_column_size`).
 */
export const SYNC_TRACK_BYTES = 4096;

/** Optional fields dropped, in order, when a track is over the budget. */
const TRIM_ORDER = [
  'sourceId',
  'sourceUrl',
  'sourceSite',
  'spotifyId',
  'isrc',
  'artUrl',
  'genre',
  'album',
  'year',
  'durationSec',
] as const;

const encoder = new TextEncoder();
const jsonBytes = (value: unknown): number =>
  encoder.encode(JSON.stringify(value)).length;

/**
 * The synced track for one stack row: trimmed to `SYNC_TRACK_BYTES` by dropping
 * optional fields (id, provider, title and artist are kept). Null when it still
 * does not fit; that entry stays on this device only.
 */
export function fitSyncTrack(t: Track): SyncTrack | null {
  const out = toSyncTrack(t);
  if (jsonBytes(out) <= SYNC_TRACK_BYTES) return out;
  for (const key of TRIM_ORDER) {
    delete out[key];
    if (jsonBytes(out) <= SYNC_TRACK_BYTES) return out;
  }
  return null;
}

/**
 * Cloud data is untrusted: art and page links are kept only in the schemes the
 * app produces (see `remote-url.ts`); anything else is dropped.
 */
export function fromSyncTrack(s: SyncTrack): Track {
  const t: Track = {
    id: s.id,
    providerId: s.providerId,
    title: s.title,
    artist: s.artist,
  };
  if (s.album) t.album = s.album;
  if (s.year !== undefined) t.year = s.year;
  if (s.genre) t.genre = s.genre;
  if (s.durationSec !== undefined) t.durationSec = s.durationSec;
  const artUrl = remoteArtUrl(s.artUrl);
  if (artUrl !== undefined) t.artUrl = artUrl;
  if (s.isrc) t.isrc = s.isrc;
  if (s.spotifyId) t.external = { spotifyId: s.spotifyId };
  const sourceUrl = remoteHttpUrl(s.sourceUrl);
  if (sourceUrl !== undefined)
    t.source = {
      site: s.sourceSite ?? '',
      url: sourceUrl,
      ...(s.sourceId ? { id: s.sourceId } : {}),
    };
  return t;
}

/** Synced content of a playlist (what its hash covers). */
export function playlistContent(p: SyncPlaylist): unknown {
  return {
    name: p.name,
    visibility: p.visibility,
    autoDownload: p.autoDownload,
    trackIds: p.trackIds,
  };
}

/** Synced content of an import session (what its hash covers). */
export function importSessionContent(
  s: Omit<SyncImportSession, 'updatedAt' | 'deletedAt'>,
): Omit<SyncImportSession, 'updatedAt' | 'deletedAt'> {
  return {
    id: s.id,
    kind: s.kind,
    label: s.label,
    createdAt: s.createdAt,
    added: s.added,
    skipped: s.skipped,
    failed: s.failed,
    trackIds: [...s.trackIds],
  };
}
