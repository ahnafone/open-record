import postgres, { type Sql, type TransactionSql } from 'postgres';
import { runMigrations } from '../db/migrate';
import {
  SYNC_LIMITS,
  SyncQuotaError,
  latestPerKey,
  resolveQuotas,
  type ExclusionItem,
  type ExclusionRow,
  type ImportSessionRow,
  type LibraryRow,
  type PlayCountRow,
  type PlayIncrement,
  type PlaylistPush,
  type PlaylistRow,
  type PlaylistTrackRow,
  type StackRow,
  type SyncQuotas,
  iso,
  ms,
} from './sync-rows';
import type {
  ExclusionPull,
  PlayTotal,
  StackChange,
  StackResult,
  SyncPull,
  SyncStore,
} from './sync-store';

/** Rows per multi-row INSERT. Keeps each statement under Postgres' 65535-parameter limit. */
const CHUNK = 500;
/** Track rows per playlist INSERT (5 parameters each). */
const TRACK_CHUNK = 5000;
/** Play increments per INSERT (about 20 parameters each). */
const PLAY_CHUNK = 1000;

const LIBRARY_COLS = [
  'user_id', 'track_id', 'provider_id', 'title', 'artist', 'album', 'year', 'genre',
  'duration_sec', 'art_url', 'isrc', 'spotify_id', 'source_site', 'source_url', 'source_id',
  'saved', 'saved_at', 'updated_at', 'deleted_at',
] as const;
/** Library columns returned to the client: LIBRARY_COLS without user_id. */
const LIBRARY_SELECT = LIBRARY_COLS.filter((c) => c !== 'user_id');

const PLAY_META = [
  'provider_id', 'title', 'artist', 'album', 'year', 'genre', 'duration_sec', 'art_url',
  'isrc', 'spotify_id', 'source_site', 'source_url', 'source_id',
] as const;

const PLAY_SELECT = [
  'track_id', 'count', 'first_played_at', 'last_played_at', ...PLAY_META,
] as const;

const SESSION_COLS: string[] = [
  'user_id', 'id', 'kind', 'label', 'created_at', 'added', 'skipped', 'failed', 'track_ids',
  'updated_at', 'deleted_at',
];

/** Read-only snapshot for the pull and exclusions reads: one view of every table. */
const SNAPSHOT = 'isolation level repeatable read read only';

const CHUNK_ITEMS = <T>(rows: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size) as T[]);
  return out;
};

/**
 * Serialises every write of one account (and the stack's cap check, which uses the
 * same key). Concurrent first writes then see each other's commits, so the
 * last-write-wins check and the quota count cannot race.
 */
const lockAccount = (tx: TransactionSql, userId: string) =>
  tx`select pg_advisory_xact_lock(hashtext(${userId}))`;

/**
 * The synced_at stamp for a write. Call it AFTER lockAccount: now() is the
 * transaction start, so a stamp taken before the lock would age by the lock wait.
 * clock_timestamp() is the real time at this call; under the account lock, later
 * writers of the same account always stamp later.
 */
const stampAfterLock = async (tx: TransactionSql): Promise<string> => {
  const [{ ts }] = await tx<{ ts: string }[]>`select clock_timestamp() as ts`;
  return ts;
};

/**
 * Postgres prints timestamptz as "2026-11-17 10:00:00.123+00" (a short offset,
 * a space). Date.parse does not accept that form everywhere, so normalise it.
 */
export function parseTimestamptz(value: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?([+-]\d{2})(?::?(\d{2}))?$/.exec(value);
  const normalised = m
    ? `${m[1]}T${m[2]}${m[3] ? m[3].slice(0, 4) : ''}${m[4]}:${m[5] ?? '00'}`
    : value;
  return new Date(normalised).toISOString();
}

/** Timestamps come back as canonical ISO strings (the API's form), never Date objects. */
const TIMESTAMP_TYPE = {
  to: 1184,
  from: [1184],
  serialize: (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)),
  parse: parseTimestamptz,
};

/** Postgres-backed SyncStore. Every statement filters on the caller's user_id. */
export class PgSyncStore implements SyncStore {
  constructor(
    private readonly sql: Sql,
    /** Migration ids applied by this process at startup (empty when up to date). */
    readonly appliedMigrations: readonly string[] = [],
    private readonly quotas: SyncQuotas = resolveQuotas(),
  ) {}

  /**
   * Newest synced_at of the pulled tables. Clients compare it with their stored
   * cursor; a row committed late can carry an older stamp, so pull on app start
   * as well (docs/sync-api.md).
   */
  async head(userId: string): Promise<string | null> {
    const [row] = await this.sql<{ head: string | null }[]>`
      select greatest(
        (select max(synced_at) from library_items where user_id = ${userId}),
        (select max(synced_at) from playlists where user_id = ${userId}),
        (select max(synced_at) from import_sessions where user_id = ${userId})
      ) as head`;
    return row?.head ?? null;
  }

  async pull(userId: string, since: string | null): Promise<SyncPull> {
    // One snapshot: playlists and their tracks are read from the same state.
    return this.sql.begin(SNAPSHOT, async (tx) => {
      const [{ cursor }] = await tx<{ cursor: string }[]>`select now() as cursor`;
      const library = await tx<LibraryRow[]>`
        select ${tx(LIBRARY_SELECT)} from library_items
        where user_id = ${userId}
          and (${since}::timestamptz is null or synced_at >= ${since}::timestamptz)
        order by track_id`;
      const playlists = await tx<PlaylistRow[]>`
        select id, name, visibility, auto_download, created_at, updated_at, deleted_at
        from playlists
        where user_id = ${userId}
          and (${since}::timestamptz is null or synced_at >= ${since}::timestamptz)
        order by id`;
      const playlistTracks = await tx<PlaylistTrackRow[]>`
        select pt.playlist_id, pt.position, pt.track_id, pt.added_at
        from playlist_tracks pt
        join playlists p on p.user_id = pt.user_id and p.id = pt.playlist_id
        where pt.user_id = ${userId}
          and p.deleted_at is null
          and (${since}::timestamptz is null or p.synced_at >= ${since}::timestamptz)
        order by pt.playlist_id, pt.position`;
      const importSessions = await tx<ImportSessionRow[]>`
        select id, kind, label, created_at, added, skipped, failed, track_ids, updated_at, deleted_at
        from import_sessions
        where user_id = ${userId}
          and (${since}::timestamptz is null or synced_at >= ${since}::timestamptz)
        order by id`;
      return { library, playlists, playlistTracks, importSessions, cursor };
    });
  }

  async pushLibrary(userId: string, rows: LibraryRow[]): Promise<void> {
    if (!rows.length) return;
    await this.sql.begin(async (tx) => {
      await lockAccount(tx, userId);
      const [{ n }] = await tx<{ n: string | number }[]>`
        select count(*) as n from library_items where user_id = ${userId}`;
      const found = await tx<{ track_id: string }[]>`
        select track_id from library_items
        where user_id = ${userId} and track_id = any(${rows.map((r) => r.track_id)}::text[])`;
      if (Number(n) + rows.length - found.length > this.quotas.libraryRows) {
        throw new SyncQuotaError('libraryRows', this.quotas.libraryRows);
      }
      const stamp = await stampAfterLock(tx);
      for (const chunk of CHUNK_ITEMS(rows, CHUNK)) {
        const values = chunk.map((r) => ({ ...r, user_id: userId, synced_at: stamp }));
        // synced_at is excluded.synced_at: set only where the guard lets the row apply.
        await tx`
          insert into library_items ${tx(values, ...LIBRARY_COLS, 'synced_at')}
          on conflict (user_id, track_id) do update set
            provider_id = excluded.provider_id, title = excluded.title, artist = excluded.artist,
            album = excluded.album, year = excluded.year, genre = excluded.genre,
            duration_sec = excluded.duration_sec, art_url = excluded.art_url, isrc = excluded.isrc,
            spotify_id = excluded.spotify_id, source_site = excluded.source_site,
            source_url = excluded.source_url, source_id = excluded.source_id,
            saved = excluded.saved, saved_at = excluded.saved_at,
            updated_at = excluded.updated_at, deleted_at = excluded.deleted_at,
            synced_at = excluded.synced_at
          where excluded.updated_at >= library_items.updated_at`;
      }
    });
  }

  /**
   * One transaction for the whole list, in order, under the account lock. A quota
   * error rolls back every playlist of the call.
   */
  async pushPlaylists(
    userId: string,
    rows: PlaylistPush[],
  ): Promise<{ id: string; applied: boolean }[]> {
    if (!rows.length) return [];
    return this.sql.begin(async (tx) => {
      await lockAccount(tx, userId);
      const stamp = await stampAfterLock(tx);
      const [{ n: playlistRows }] = await tx<{ n: string | number }[]>`
        select count(*) as n from playlists where user_id = ${userId}`;
      const [{ n: trackRows }] = await tx<{ n: string | number }[]>`
        select count(*) as n from playlist_tracks where user_id = ${userId}`;
      let playlistCount = Number(playlistRows);
      let trackCount = Number(trackRows);

      const results: { id: string; applied: boolean }[] = [];
      for (const p of rows) {
        // Why the upsert below needs no `where` guard: the account lock is held for the
        // whole transaction, so no other writer of this account can change the row
        // between this select and the insert. The check here is the only LWW test.
        const [current] = await tx<{ updated_at: string }[]>`
          select updated_at from playlists where user_id = ${userId} and id = ${p.id}`;
        // Strictly later than the stored row: an equal clock is ignored (push_playlist).
        if (current && ms(current.updated_at) >= ms(p.updated_at)) {
          results.push({ id: p.id, applied: false });
          continue;
        }
        let oldTracks = 0;
        if (current) {
          const [{ n }] = await tx<{ n: string | number }[]>`
            select count(*) as n from playlist_tracks
            where user_id = ${userId} and playlist_id = ${p.id}`;
          oldTracks = Number(n);
        } else {
          playlistCount += 1;
          if (playlistCount > this.quotas.playlists) {
            throw new SyncQuotaError('playlists', this.quotas.playlists);
          }
        }
        trackCount += (p.deleted_at ? 0 : p.track_ids.length) - oldTracks;
        if (trackCount > this.quotas.playlistTracks) {
          throw new SyncQuotaError('playlistTracks', this.quotas.playlistTracks);
        }

        // Plain upsert (no where guard): the select above already decided this write applies.
        await tx`
          insert into playlists
            (user_id, id, name, visibility, auto_download, created_at, updated_at, deleted_at, synced_at)
          values
            (${userId}, ${p.id}, ${p.name}, ${p.visibility}, ${p.auto_download},
             ${p.created_at}, ${p.updated_at}, ${p.deleted_at}, ${stamp})
          on conflict (user_id, id) do update set
            name = excluded.name, visibility = excluded.visibility,
            auto_download = excluded.auto_download, updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at, synced_at = excluded.synced_at`;

        await tx`delete from playlist_tracks where user_id = ${userId} and playlist_id = ${p.id}`;
        if (!p.deleted_at && p.track_ids.length) {
          const trackRowsToInsert = p.track_ids.map((trackId, position) => ({
            user_id: userId,
            playlist_id: p.id,
            position,
            track_id: trackId,
            added_at: p.added_at[position] ?? null,
          }));
          for (const chunk of CHUNK_ITEMS(trackRowsToInsert, TRACK_CHUNK)) {
            await tx`
              insert into playlist_tracks ${tx(
                chunk,
                'user_id',
                'playlist_id',
                'position',
                'track_id',
                'added_at',
              )}`;
          }
        }
        results.push({ id: p.id, applied: true });
      }
      return results;
    });
  }

  async pushSessions(userId: string, rows: ImportSessionRow[]): Promise<void> {
    if (!rows.length) return;
    await this.sql.begin(async (tx) => {
      await lockAccount(tx, userId);
      const found = await tx<{ id: string; updated_at: string; n: string | number }[]>`
        select id, updated_at, cardinality(track_ids) as n from import_sessions
        where user_id = ${userId} and id = any(${rows.map((r) => r.id)}::text[])`;
      const stored = new Map(found.map((f) => [f.id, f]));
      const [{ n: sessionRows }] = await tx<{ n: string | number }[]>`
        select count(*) as n from import_sessions where user_id = ${userId}`;
      const [{ t: idRows }] = await tx<{ t: string | number }[]>`
        select coalesce(sum(cardinality(track_ids)), 0) as t from import_sessions
        where user_id = ${userId}`;

      // Only the rows that will apply (stored updated_at <= incoming) change the totals.
      const sessionCount = Number(sessionRows) + rows.filter((r) => !stored.has(r.id)).length;
      let trackCount = Number(idRows);
      for (const r of rows) {
        const prev = stored.get(r.id);
        if (prev && ms(prev.updated_at) > ms(r.updated_at)) continue;
        trackCount += r.track_ids.length - (prev ? Number(prev.n) : 0);
      }
      if (sessionCount > this.quotas.importSessions) {
        throw new SyncQuotaError('importSessions', this.quotas.importSessions);
      }
      if (trackCount > this.quotas.importSessionTracks) {
        throw new SyncQuotaError('importSessionTracks', this.quotas.importSessionTracks);
      }

      const stamp = await stampAfterLock(tx);
      for (const chunk of CHUNK_ITEMS(rows, CHUNK)) {
        const values = chunk.map((r) => ({ ...r, user_id: userId, synced_at: stamp }));
        await tx`
          insert into import_sessions ${tx(values as Record<string, unknown>[], ...SESSION_COLS, 'synced_at')}
          on conflict (user_id, id) do update set
            kind = excluded.kind, label = excluded.label, created_at = excluded.created_at,
            added = excluded.added, skipped = excluded.skipped, failed = excluded.failed,
            track_ids = excluded.track_ids, updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at, synced_at = excluded.synced_at
          where excluded.updated_at >= import_sessions.updated_at`;
      }
    });
  }

  async playCounts(userId: string): Promise<PlayCountRow[]> {
    const rows = await this.sql<
      (Omit<PlayCountRow, 'count'> & { count: string | number })[]
    >`
      select ${this.sql(PLAY_SELECT)} from play_counts
      where user_id = ${userId}
      order by track_id`;
    return rows.map((r) => ({ ...r, count: Number(r.count) }));
  }

  async recordPlays(userId: string, plays: PlayIncrement[], now: number): Promise<PlayTotal[]> {
    if (!plays.length) return [];
    const nowIso = iso(now);
    return this.sql.begin(async (tx) => {
      await lockAccount(tx, userId);
      // One play_counts row per track: the quota counts distinct tracks, new and stored.
      const ids = [...new Set(plays.map((p) => p.track_id))];
      const [{ n }] = await tx<{ n: string | number }[]>`
        select count(*) as n from play_counts where user_id = ${userId}`;
      const known = await tx<{ track_id: string }[]>`
        select track_id from play_counts
        where user_id = ${userId} and track_id = any(${ids}::text[])`;
      if (Number(n) + ids.length - known.length > this.quotas.playCounts) {
        throw new SyncQuotaError('playCounts', this.quotas.playCounts);
      }
      for (const chunk of CHUNK_ITEMS(plays, PLAY_CHUNK)) {
        const values = chunk.map((p) => ({
          user_id: userId,
          track_id: p.track_id,
          count: p.count,
          first_played_at: iso(p.firstPlayedAt),
          last_played_at: iso(p.lastPlayedAt),
          ...Object.fromEntries(PLAY_META.map((k) => [k, p[k]])),
        }));
        // Increments add, the window widens, metadata already stored wins.
        const playCols: string[] = [
          'user_id',
          'track_id',
          'count',
          'first_played_at',
          'last_played_at',
          ...PLAY_META,
        ];
        await tx`
          insert into play_counts ${tx(values as Record<string, unknown>[], ...playCols)}
          on conflict (user_id, track_id) do update set
            count = play_counts.count + excluded.count,
            first_played_at = least(play_counts.first_played_at, excluded.first_played_at),
            last_played_at = greatest(play_counts.last_played_at, excluded.last_played_at),
            updated_at = ${nowIso}::timestamptz,
            provider_id = coalesce(play_counts.provider_id, excluded.provider_id),
            title = coalesce(play_counts.title, excluded.title),
            artist = coalesce(play_counts.artist, excluded.artist),
            album = coalesce(play_counts.album, excluded.album),
            year = coalesce(play_counts.year, excluded.year),
            genre = coalesce(play_counts.genre, excluded.genre),
            duration_sec = coalesce(play_counts.duration_sec, excluded.duration_sec),
            art_url = coalesce(play_counts.art_url, excluded.art_url),
            isrc = coalesce(play_counts.isrc, excluded.isrc),
            spotify_id = coalesce(play_counts.spotify_id, excluded.spotify_id),
            source_site = coalesce(play_counts.source_site, excluded.source_site),
            source_url = coalesce(play_counts.source_url, excluded.source_url),
            source_id = coalesce(play_counts.source_id, excluded.source_id)`;
      }
      const trackIds = plays.map((p) => p.track_id);
      const totals = await tx<
        { track_id: string; count: string | number; first_played_at: string; last_played_at: string }[]
      >`
        select track_id, count, first_played_at, last_played_at from play_counts
        where user_id = ${userId} and track_id = any(${trackIds}::text[])
        order by track_id`;
      return totals.map((t) => ({ ...t, count: Number(t.count) }));
    });
  }

  async stack(userId: string): Promise<StackRow[]> {
    return this.sql<StackRow[]>`
      select entry_id, position, track from stack_entries
      where user_id = ${userId}
      order by position, entry_id`;
  }

  async pushStack(userId: string, change: StackChange): Promise<StackResult> {
    return this.sql.begin(async (tx: TransactionSql): Promise<StackResult> => {
      // Same lock key as the cap trigger, so concurrent writers of one stack serialize.
      await lockAccount(tx, userId);

      // Removes first: they free cap room for the upserts.
      if (change.remove.length) {
        await tx`
          delete from stack_entries
          where user_id = ${userId} and entry_id = any(${change.remove}::text[])`;
      }

      const ids = change.upsert.map((r) => r.entry_id);
      const existing = new Set<string>();
      if (ids.length) {
        const found = await tx<{ entry_id: string }[]>`
          select entry_id from stack_entries
          where user_id = ${userId} and entry_id = any(${ids}::text[])`;
        for (const r of found) existing.add(r.entry_id);
      }
      const [{ n }] = await tx<{ n: string | number }[]>`
        select count(*) as n from stack_entries where user_id = ${userId}`;
      let total = Number(n);

      // Same order as the trigger: each new row past the cap is refused.
      const accepted: StackRow[] = [];
      const full: string[] = [];
      for (const row of change.upsert) {
        if (existing.has(row.entry_id)) {
          accepted.push(row);
        } else if (total >= SYNC_LIMITS.stackCap) {
          full.push(row.entry_id);
        } else {
          total += 1;
          accepted.push(row);
        }
      }
      for (const chunk of CHUNK_ITEMS(accepted, CHUNK)) {
        const values = chunk.map((r) => ({
          user_id: userId,
          entry_id: r.entry_id,
          position: r.position,
          track: tx.json(r.track as never),
        }));
        await tx`
          insert into stack_entries ${tx(values, 'user_id', 'entry_id', 'position', 'track')}
          on conflict (user_id, entry_id) do update set
            position = excluded.position, track = excluded.track`;
      }

      // Moves wait for the caller's retry when the cap refused an entry.
      if (!full.length && change.move.length) {
        await tx`
          update stack_entries as s set position = m.position
          from (
            select unnest(${change.move.map((m) => m.entry_id)}::text[]) as entry_id,
                   unnest(${change.move.map((m) => m.position)}::int[]) as position
          ) as m
          where s.user_id = ${userId} and s.entry_id = m.entry_id`;
      }
      return { rejected: [], full };
    });
  }

  async exclusions(userId: string, since: string | null, now: number): Promise<ExclusionPull> {
    const cutoff = iso(now - SYNC_LIMITS.exclusionWindowMs);
    return this.sql.begin(SNAPSHOT, async (tx) => {
      const [{ cursor }] = await tx<{ cursor: string }[]>`select now() as cursor`;
      const rows = await tx<ExclusionRow[]>`
        select track_id, excluded_at from recent_exclusions
        where user_id = ${userId}
          and excluded_at >= ${cutoff}::timestamptz
          and (${since}::timestamptz is null or synced_at >= ${since}::timestamptz)
        order by track_id`;
      return { exclusions: rows, cursor };
    });
  }

  async recordExclusions(userId: string, items: ExclusionItem[], now: number): Promise<void> {
    const cutoff = iso(now - SYNC_LIMITS.exclusionWindowMs);
    await this.sql.begin(async (tx) => {
      await lockAccount(tx, userId);
      const stamp = await stampAfterLock(tx);
      // Same batch rule as the RPC: one row per track, the later time wins.
      const latest = latestPerKey(items, (i) => i.track_id, (i) => i.excluded_at);
      for (const chunk of CHUNK_ITEMS(latest, CHUNK)) {
        const values = chunk.map((i) => ({
          user_id: userId,
          track_id: i.track_id,
          excluded_at: iso(i.excluded_at),
          synced_at: stamp,
        }));
        await tx`
          insert into recent_exclusions ${tx(values as Record<string, unknown>[], 'user_id', 'track_id', 'excluded_at', 'synced_at')}
          on conflict (user_id, track_id) do update set
            excluded_at = greatest(recent_exclusions.excluded_at, excluded.excluded_at),
            synced_at = excluded.synced_at`;
      }
      await tx`
        delete from recent_exclusions
        where user_id = ${userId} and excluded_at < ${cutoff}::timestamptz`;
      await tx`
        delete from recent_exclusions
        where user_id = ${userId}
          and track_id in (
            select track_id from recent_exclusions
            where user_id = ${userId}
            order by excluded_at desc, track_id
            offset ${SYNC_LIMITS.exclusionCap}
          )`;
    });
  }

  /**
   * Deletes every sync row of the account, under the account lock so an in-flight
   * write cannot land between the deletes. Re-runnable: a second call deletes nothing.
   * Other devices with an unexpired JWT can write again until it expires, unless the
   * approval gate refuses the account (docs/sync-api.md).
   */
  async deleteAccountData(userId: string): Promise<void> {
    await this.sql.begin(async (tx) => {
      await lockAccount(tx, userId);
      await tx`delete from playlist_tracks where user_id = ${userId}`;
      await tx`delete from playlists where user_id = ${userId}`;
      await tx`delete from library_items where user_id = ${userId}`;
      await tx`delete from import_sessions where user_id = ${userId}`;
      await tx`delete from play_counts where user_id = ${userId}`;
      await tx`delete from stack_entries where user_id = ${userId}`;
      await tx`delete from recent_exclusions where user_id = ${userId}`;
    });
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}

/**
 * Connects to the server's Postgres, applies the pending migrations and returns
 * the store. Throws when the database is unreachable or a migration fails; the
 * caller decides whether the server starts without sync. `quotas` overrides the
 * defaults (tests only).
 */
export async function createPgSyncStore(
  url: string,
  quotas: Partial<SyncQuotas> = {},
): Promise<PgSyncStore> {
  const sql = postgres(url, {
    max: 5,
    idle_timeout: 30,
    connect_timeout: 10,
    // Migration notices (e.g. "relation already exists") are not useful at runtime.
    onnotice: () => undefined,
    types: { timestamp: TIMESTAMP_TYPE },
  });
  try {
    const applied = await runMigrations(sql);
    return new PgSyncStore(sql, applied, resolveQuotas(quotas));
  } catch (err) {
    // The original error is what the caller needs; a failed close is not.
    await sql.end({ timeout: 1 }).catch(() => undefined);
    throw err;
  }
}
