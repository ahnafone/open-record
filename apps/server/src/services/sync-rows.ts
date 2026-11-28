/**
 * Row shapes of the /sync API and the pure rules the Supabase RPCs applied
 * (record_plays, record_exclusions). Row field names are the Supabase column
 * names; timestamps are ISO-8601 strings. user_id never appears in a row: it is
 * always the verified JWT `sub`.
 */

/** Limits. Each mirrors a Supabase column check or RPC guard, or a client chunk size. */
export const SYNC_LIMITS = {
  /** Library rows per push (the client's upsert chunk). */
  libraryPerPush: 500,
  /** Playlists per push. */
  playlistsPerPush: 100,
  /** Track ids per playlist (push_playlist: "playlist too long" above 10000). */
  playlistTracks: 10_000,
  /** Import sessions per push. */
  sessionsPerPush: 200,
  /** Track ids per import session (import_sessions.track_ids cardinality check). */
  sessionTracks: 10_000,
  /** Play increments per record call (record_plays accepts 10000; the client sends 500). */
  playsPerRecord: 1000,
  /** Stack entries upserted per push (the client's chunk). */
  stackUpsertPerPush: 500,
  /** Stack moves per push. */
  stackMovesPerPush: 2000,
  /** Stack removals per push. */
  stackRemovesPerPush: 2000,
  /** Entries per Your Stack (stack_entries_enforce_cap). */
  stackCap: 500,
  /** Exclusions per record call (record_exclusions: "too many exclusions" above 2000). */
  exclusionsPerRecord: 2000,
  /** Exclusions kept per user (record_exclusions cap). */
  exclusionCap: 2000,
  /** Exclusion window: rows older than this exclude nothing and are dropped. */
  exclusionWindowMs: 12 * 60 * 60 * 1000,
  /** Largest accepted push body. Route-level bodyLimit; larger bodies get 413. */
  pushBodyBytes: 8 * 1024 * 1024,
  /**
   * Largest stack body: 500 upserts of a track at the 8 KiB cap (about 4 MiB) plus
   * 4000 small move/remove entries. Route-level bodyLimit.
   */
  stackBodyBytes: 6 * 1024 * 1024,
  /**
   * Largest play-count record body: 1000 plays whose metadata is at the column
   * maxima (up to about 9 KiB each, before JSON escaping). Route-level bodyLimit.
   */
  playsBodyBytes: 10 * 1024 * 1024,
  /** Largest stack entry track, as JSON text (stack_entries.track check). */
  stackTrackBytes: 8192,
} as const;

/**
 * Per-account quotas. Tombstones count: a deleted row keeps its slot until the
 * account is deleted. A push that would take an account past one is refused with
 * SyncQuotaError before anything in that request is written by the store.
 */
export const SYNC_QUOTAS = {
  /** Library rows (live and tombstones). */
  libraryRows: 100_000,
  /** Playlists (live and tombstones). */
  playlists: 500,
  /** Track rows across all playlists. */
  playlistTracks: 200_000,
  /** Import sessions (live and tombstones). */
  importSessions: 2_000,
  /** Track ids across all import sessions. */
  importSessionTracks: 200_000,
  /** Distinct tracks with a play count (one row per track). */
  playCounts: 100_000,
} as const;

export type SyncQuotaName = keyof typeof SYNC_QUOTAS;
export type SyncQuotas = Record<SyncQuotaName, number>;

/** Default quotas with overrides (the store tests lower them to hit the caps cheaply). */
export function resolveQuotas(overrides: Partial<SyncQuotas> = {}): SyncQuotas {
  return { ...SYNC_QUOTAS, ...overrides };
}

/** A push that would exceed an account quota. Routes answer 422; the store writes nothing for the call. */
export class SyncQuotaError extends Error {
  constructor(
    readonly quota: SyncQuotaName,
    readonly limit: number,
  ) {
    super(`${quota} quota of ${limit} reached`);
  }
}

/** Epoch-ms bounds the RPCs accept for a client time (2000-01-01 to 2100-01-01). */
const MIN_CLIENT_MS = 946_684_800_000;
const MAX_CLIENT_MS = 4_102_444_800_000;
/** Plays per track in one record call (record_plays clamps to 10000). */
const MAX_PLAYS_PER_TRACK = 10_000;

export interface LibraryRow {
  track_id: string;
  provider_id: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  year: number | null;
  genre: string | null;
  duration_sec: number | null;
  art_url: string | null;
  isrc: string | null;
  spotify_id: string | null;
  source_site: string | null;
  source_url: string | null;
  source_id: string | null;
  saved: boolean;
  saved_at: string | null;
  updated_at: string;
  deleted_at: string | null;
}

export interface PlaylistRow {
  id: string;
  name: string;
  visibility: 'private' | 'public';
  auto_download: boolean;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** A playlist push: its row plus the full ordered track list (replace-all). */
export interface PlaylistPush extends PlaylistRow {
  /** Ordered track ids; empty for a tombstone. */
  track_ids: string[];
  /** Aligned by index with track_ids; missing or null entries store null. */
  added_at: (string | null)[];
}

export interface PlaylistTrackRow {
  playlist_id: string;
  position: number;
  track_id: string;
  added_at: string | null;
}

export interface ImportSessionRow {
  id: string;
  kind: 'files' | 'spotify' | 'youtube' | null;
  label: string | null;
  created_at: string;
  added: number;
  skipped: number;
  failed: number;
  track_ids: string[];
  updated_at: string;
  deleted_at: string | null;
}

/** Metadata columns shared by play_counts (same names and bounds as library_items). */
export interface TrackColumns {
  provider_id: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  year: number | null;
  genre: string | null;
  duration_sec: number | null;
  art_url: string | null;
  isrc: string | null;
  spotify_id: string | null;
  source_site: string | null;
  source_url: string | null;
  source_id: string | null;
}

export interface PlayCountRow extends TrackColumns {
  track_id: string;
  count: number;
  first_played_at: string;
  last_played_at: string;
}

/** One aggregated play increment per track (what record_plays inserts). */
export interface PlayIncrement extends TrackColumns {
  track_id: string;
  count: number;
  /** Epoch ms. */
  firstPlayedAt: number;
  /** Epoch ms. */
  lastPlayedAt: number;
}

export interface StackRow {
  entry_id: string;
  position: number;
  track: Record<string, unknown>;
}

export interface ExclusionRow {
  track_id: string;
  excluded_at: string;
}

export interface ExclusionItem {
  track_id: string;
  /** Epoch ms. */
  excluded_at: number;
}

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Trimmed text, or null when blank; cut to `max` characters (SQL nullif(btrim) + left). */
function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t ? t.slice(0, max) : null;
}

/** Digits-only integer text (the SQL `~ '^[0-9]{1,n}$'` checks), or null. */
function digits(value: unknown, maxDigits: number): number | null {
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value : null;
  if (s === null || !new RegExp(`^[0-9]{1,${maxDigits}}$`).test(s)) return null;
  return Number(s);
}

/**
 * The metadata copy a play increment carries (the app's camelCase SyncTrack).
 * Non-object tracks give no metadata, as `->> 'key'` on a non-object does.
 */
function trackColumns(track: unknown): TrackColumns {
  const t = isObject(track) ? track : {};
  return {
    provider_id: text(t['providerId'], 64),
    title: text(t['title'], 500),
    artist: text(t['artist'], 500),
    album: text(t['album'], 500),
    year: digits(t['year'], 4),
    genre: text(t['genre'], 100),
    duration_sec: digits(t['durationSec'], 6),
    art_url: text(t['artUrl'], 2048),
    isrc: text(t['isrc'], 32),
    spotify_id: text(t['spotifyId'], 64),
    source_site: text(t['sourceSite'], 64),
    source_url: text(t['sourceUrl'], 4096),
    source_id: text(t['sourceId'], 512),
  };
}

/** Client time in range, or undefined (the SQL falls back to now()). */
function clientMs(value: unknown): number | undefined {
  return typeof value === 'number' && value >= MIN_CLIENT_MS && value <= MAX_CLIENT_MS
    ? value
    : undefined;
}

/** A track id as the store keys it: trimmed, 1-512 chars, never a device-only local: track. */
function syncTrackId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id.length > 512 || id.startsWith('local:')) return null;
  return id;
}

/**
 * Port of record_plays(): cleans a batch of { track_id, count, at, first, track }
 * entries and aggregates them per track. Malformed entries are skipped, not
 * fatal. Per track: counts add up, the window widens (earliest first, latest
 * last) and the first non-null metadata in the batch is kept.
 */
export function normalizePlays(entries: readonly unknown[], now: number): PlayIncrement[] {
  const byTrack = new Map<string, PlayIncrement>();
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    const trackId = syncTrackId(entry['track_id']);
    if (!trackId) continue;
    const raw = entry['count'];
    const plays = typeof raw === 'number' ? Math.trunc(Math.min(raw, MAX_PLAYS_PER_TRACK)) : 0;
    if (plays < 1) continue;
    const playedAt = clientMs(entry['at']) ?? now;
    const firstAt = clientMs(entry['first']) ?? playedAt;
    const meta = trackColumns(entry['track']);

    const prev = byTrack.get(trackId);
    if (!prev) {
      byTrack.set(trackId, {
        track_id: trackId,
        count: plays,
        firstPlayedAt: firstAt,
        lastPlayedAt: playedAt,
        ...meta,
      });
      continue;
    }
    prev.count += plays;
    prev.firstPlayedAt = Math.min(prev.firstPlayedAt, firstAt);
    prev.lastPlayedAt = Math.max(prev.lastPlayedAt, playedAt);
    for (const key of Object.keys(meta) as (keyof TrackColumns)[]) {
      if (prev[key] === null) (prev as unknown as Raw)[key] = meta[key];
    }
  }
  return [...byTrack.values()];
}

/**
 * Port of the cleaning in record_exclusions(): one entry per track with the
 * latest time, times clamped into the sane range and never after `now`, and
 * entries older than the 12-hour window dropped. Malformed entries are skipped.
 */
export function normalizeExclusions(entries: readonly unknown[], now: number): ExclusionItem[] {
  const latest = new Map<string, number>();
  const cutoff = now - SYNC_LIMITS.exclusionWindowMs;
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    const trackId = syncTrackId(entry['track_id']);
    const at = entry['at'];
    if (!trackId || typeof at !== 'number') continue;
    const clamped = Math.min(Math.max(at, MIN_CLIENT_MS), MAX_CLIENT_MS);
    const when = Math.min(clamped, now);
    if (when < cutoff) continue;
    latest.set(trackId, Math.max(latest.get(trackId) ?? 0, when));
  }
  return [...latest].map(([track_id, excluded_at]) => ({ track_id, excluded_at }));
}

/**
 * Keeps one row per key for a batch upsert (Postgres rejects two writes to one
 * row in a single INSERT). The row with the later clock wins, ties go to the
 * later entry, as a sequential last-write-wins apply would.
 */
export function latestPerKey<T>(
  rows: readonly T[],
  key: (row: T) => string,
  clock: (row: T) => number,
): T[] {
  const best = new Map<string, T>();
  for (const row of rows) {
    const k = key(row);
    const prev = best.get(k);
    if (!prev || clock(row) >= clock(prev)) best.set(k, row);
  }
  return [...best.values()];
}

/** Ms of an ISO string (or NaN). */
export const ms = (iso: string): number => Date.parse(iso);

/** Canonical ISO string for a clock value (what the store returns). */
export const iso = (value: number): string => new Date(value).toISOString();

/** A live library row must carry the metadata the table's check requires. */
export function libraryRowProblem(row: LibraryRow): string | null {
  if (row.deleted_at) return null;
  return row.provider_id && row.title !== null && row.artist !== null
    ? null
    : 'live library rows need provider_id, title and artist';
}

/** A live import session must carry a kind and a label (the table's check). */
export function sessionRowProblem(row: ImportSessionRow): string | null {
  if (row.deleted_at) return null;
  return row.kind && row.label ? null : 'live import sessions need kind and label';
}
