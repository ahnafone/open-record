import {
  SUPABASE_SYNC_BACKEND,
  SyncPort,
  type SyncCursorBasis,
  type SyncImportSession,
  type SyncLibraryItem,
  type SyncPlaylist,
  type SyncSnapshot,
  type SyncTrack,
} from '@open-record/state';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SupabaseAuth } from './supabase-auth';

/** PostgREST returns at most this many rows per request by default. */
const PAGE = 1000;
/** Rows per upsert request. */
const CHUNK = 500;

/** Tables with a change stamp (`synced_at`, migration 20261117120000). */
const SYNC_TABLES = ['library_items', 'playlists', 'import_sessions'] as const;
/**
 * The change stamp incremental pulls filter on: the server-stamped `synced_at`
 * once the migration is applied, else `updated_at` (the client's clock; the
 * behaviour before the migration).
 */
type CursorColumn = 'synced_at' | 'updated_at';
const EPOCH = new Date(0).toISOString();
/** Ledger id of the Supabase copy when the project lacks `synced_at`. */
const SUPABASE_UPDATED_AT_BACKEND = 'supabase:updated_at';

/** Row shapes of the sync tables (the server's `/sync/*` rows use the same names). */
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

export interface PlaylistTrackRow {
  playlist_id: string;
  position: number;
  track_id: string;
  added_at: string | null;
}

export interface ImportSessionRow {
  id: string;
  kind: SyncImportSession['kind'] | null;
  label: string | null;
  created_at: string;
  added: number;
  skipped: number;
  failed: number;
  track_ids: string[] | null;
  updated_at: string;
  deleted_at: string | null;
}

/** Column limits of public.import_sessions. */
const MAX_SESSION_LABEL = 300;
const MAX_SESSION_TRACKS = 10000;
const SESSION_KINDS: ReadonlySet<string> = new Set(['files', 'spotify', 'youtube']);

const LIBRARY_COLUMNS =
  'track_id,provider_id,title,artist,album,year,genre,duration_sec,art_url,isrc,spotify_id,source_site,source_url,source_id,saved,saved_at,updated_at,deleted_at';

/**
 * Account sync over the signed-in Supabase session (the client is shared
 * with `SupabaseAuth`). Row-level security scopes every query to the user;
 * the database applies last-write-wins on `updated_at`.
 */
export class SupabaseSync extends SyncPort {
  /** Detected once per client (memoised; a failed probe is retried later). */
  private cursorColumn: Promise<CursorColumn> | null = null;

  constructor(private readonly auth: SupabaseAuth) {
    super();
  }

  async userId(): Promise<string | null> {
    const client = await this.auth.sharedClient();
    if (!client) return null;
    const { data } = await client.auth.getSession();
    return data.session?.user.id ?? null;
  }

  /**
   * The ledger id. The `updated_at` fallback is its own id: its stamps are the
   * clients' clocks, so a ledger from the `synced_at` era (or back) starts over.
   */
  override async backend(): Promise<string> {
    const column = await this.stampColumn(await this.requireClient());
    return column === 'synced_at' ? SUPABASE_SYNC_BACKEND : SUPABASE_UPDATED_AT_BACKEND;
  }

  /**
   * The cursor is the newest stamp read (no clock reading): see `SyncPort.cursorBasis`.
   * Only meaningful with `synced_at`: the fallback reports no cursor (see `pull`).
   */
  override async cursorBasis(): Promise<SyncCursorBasis> {
    await this.stampColumn(await this.requireClient());
    return 'stamp';
  }

  /**
   * Newest change stamp over the synced tables (one row each, tombstones
   * included). playlist_tracks has none: a playlist's tracks change only with
   * its own row (push_playlist bumps it).
   */
  /**
   * Null in the `updated_at` fallback. Its stamps are client clocks, so the
   * newest one says nothing about what a pull would return. No head, no skip:
   * the fallback reports no cursor, so the store never sets `since` for it.
   */
  async head(): Promise<string | null> {
    const client = await this.requireClient();
    const column = await this.stampColumn(client);
    if (column !== 'synced_at') return null;
    return newestStamp(client, column);
  }

  /**
   * Every row, or with `since` only rows stamped at or after it. Playlist
   * tracks follow their playlist: a changed playlist's whole list is fetched.
   * The snapshot's `cursor` is read before the rows, so a row written during
   * the pull is in this pull and again in the next one (the overlap covers it).
   */
  async pull(options?: { since?: string }): Promise<SyncSnapshot> {
    const client = await this.requireClient();
    const column = await this.stampColumn(client);
    // The `updated_at` fallback reports no cursor. Its stamps are the clients'
    // clocks: an offline device can push an edit with an old `updated_at`, so an
    // incremental pull (updated_at >= cursor - overlap) would miss it. Without a
    // cursor the store runs a full pull every pass (still on the poll interval).
    // The migrated `synced_at` column gives the server's stamp and a real cursor.
    const migrated = column === 'synced_at';
    const cursor = migrated ? ((await newestStamp(client, column)) ?? EPOCH) : null;
    const since = migrated ? options?.since : undefined;
    const atLeast = since ? { column, value: since } : undefined;
    const [library, playlists, sessions] = await Promise.all([
      pageAll<LibraryRow>(client, 'library_items', LIBRARY_COLUMNS, ['track_id'], atLeast),
      pageAll<PlaylistRow>(
        client,
        'playlists',
        'id,name,visibility,auto_download,created_at,updated_at,deleted_at',
        ['id'],
        atLeast,
      ),
      pageAll<ImportSessionRow>(
        client,
        'import_sessions',
        'id,kind,label,created_at,added,skipped,failed,track_ids,updated_at,deleted_at',
        ['id'],
        atLeast,
      ),
    ]);
    const tracks = since
      ? await playlistTracksOf(client, playlists.map((p) => p.id))
      : await pageAll<PlaylistTrackRow>(
          client,
          'playlist_tracks',
          'playlist_id,position,track_id,added_at',
          ['playlist_id', 'position'],
        );
    const { trackIds, addedAt } = groupPlaylistTracks(tracks);
    return {
      library: library.map(fromLibraryRow),
      playlists: playlists.map((p) =>
        fromPlaylistRow(p, trackIds.get(p.id) ?? [], addedAt.get(p.id)),
      ),
      importSessions: sessions.flatMap((r) => fromSessionRow(r) ?? []),
      ...(cursor ? { cursor } : {}),
    };
  }

  /**
   * The column incremental pulls filter on. Probed once: a project without the
   * `synced_at` migration answers the probe with a missing-column error, and
   * then every pull uses `updated_at` instead of failing.
   */
  private stampColumn(client: SupabaseClient): Promise<CursorColumn> {
    this.cursorColumn ??= probeStampColumn(client).catch((err: unknown) => {
      this.cursorColumn = null;
      throw err;
    });
    return this.cursorColumn;
  }

  async push(changes: SyncSnapshot): Promise<void> {
    const client = await this.requireClient();
    const userId = await this.userId();
    if (!userId) throw new Error('Sign in to sync.');
    const rows = changes.library.map((i) => ({ ...toLibraryRow(i), user_id: userId }));
    for (let i = 0; i < rows.length; i += CHUNK) {
      const { error } = await client
        .from('library_items')
        .upsert(rows.slice(i, i + CHUNK), { onConflict: 'user_id,track_id' });
      if (error) throw new Error(error.message);
    }
    for (const p of changes.playlists) {
      const { error } = await client.rpc('push_playlist', {
        p_id: p.id,
        // A tombstone keeps no name locally; the column requires one.
        p_name: p.name || 'Deleted playlist',
        p_visibility: p.visibility,
        p_auto_download: p.autoDownload,
        p_created_at: iso(p.createdAt),
        p_updated_at: iso(p.updatedAt),
        p_deleted_at: p.deletedAt ? iso(p.deletedAt) : null,
        p_track_ids: p.deletedAt ? [] : p.trackIds,
        // Aligned with p_track_ids; null where the date is unknown.
        p_added_at: p.deletedAt
          ? []
          : p.trackIds.map((id) => {
              const at = p.addedAt?.[id];
              return at !== undefined && Number.isFinite(at) && at > 0 ? iso(at) : null;
            }),
      });
      if (error) throw new Error(error.message);
    }
    const sessionRows = changes.importSessions.map((s) => ({ ...toSessionRow(s), user_id: userId }));
    for (let i = 0; i < sessionRows.length; i += CHUNK) {
      const { error } = await client
        .from('import_sessions')
        .upsert(sessionRows.slice(i, i + CHUNK), { onConflict: 'user_id,id' });
      if (error) throw new Error(error.message);
    }
  }

  private async requireClient(): Promise<SupabaseClient> {
    const client = await this.auth.sharedClient();
    if (!client) throw new Error('Accounts are not set up.');
    return client;
  }
}

/** PostgREST / Postgres error for a column that does not exist (`42703`). */
function isMissingColumn(error: { code?: string; message?: string }): boolean {
  return (
    error.code === '42703' ||
    /synced_at.*does not exist|does not exist.*synced_at/.test(error.message ?? '')
  );
}

/**
 * `synced_at` when every synced table has it, else `updated_at`. Any other
 * error (network, auth) throws so the caller retries the probe later.
 */
async function probeStampColumn(client: SupabaseClient): Promise<CursorColumn> {
  const probes = await Promise.all(
    SYNC_TABLES.map((table) => client.from(table).select('synced_at').limit(1)),
  );
  let missing = false;
  for (const { error } of probes) {
    if (!error) continue;
    if (!isMissingColumn(error)) throw new Error(error.message);
    missing = true;
  }
  return missing ? 'updated_at' : 'synced_at';
}

/** The newest stamp over the synced tables in `column`, or null when none. */
async function newestStamp(
  client: SupabaseClient,
  column: CursorColumn,
): Promise<string | null> {
  const newest = await Promise.all(
    SYNC_TABLES.map((table) =>
      client.from(table).select(column).order(column, { ascending: false }).limit(1),
    ),
  );
  let max: string | null = null;
  for (const { data, error } of newest) {
    if (error) throw new Error(error.message);
    const at = (data as unknown as Record<string, string>[] | null)?.[0]?.[column];
    if (at && (max === null || Date.parse(at) > Date.parse(max))) max = at;
  }
  return max;
}

export async function pageAll<T>(
  client: SupabaseClient,
  table: string,
  columns: string,
  order: readonly string[],
  /** Optional lower bound: only rows where `column >= value`. */
  atLeast?: { column: string; value: string },
  /** Optional membership: only rows where `column` is one of `values`. */
  inList?: { column: string; values: readonly string[] },
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = client.from(table).select(columns);
    if (atLeast) query = query.gte(atLeast.column, atLeast.value);
    if (inList) query = query.in(inList.column, [...inList.values]);
    for (const column of order) query = query.order(column, { ascending: true });
    const { data, error } = await query.range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as unknown as T[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

/**
 * Track ids (in position order) and add dates per playlist, from its track
 * rows. Shared with the server backend (`sync-http.ts`).
 */
export function groupPlaylistTracks(tracks: readonly PlaylistTrackRow[]): {
  trackIds: Map<string, string[]>;
  addedAt: Map<string, Record<string, number>>;
} {
  const trackIds = new Map<string, string[]>();
  const addedAt = new Map<string, Record<string, number>>();
  const ordered = [...tracks].sort((a, b) => a.position - b.position);
  for (const t of ordered) {
    const list = trackIds.get(t.playlist_id) ?? [];
    list.push(t.track_id);
    trackIds.set(t.playlist_id, list);
    // Null for rows written before the column existed or by older clients.
    const at = t.added_at ? ms(t.added_at) : NaN;
    if (Number.isFinite(at) && at > 0) {
      const times = addedAt.get(t.playlist_id) ?? {};
      // A repeated track keeps its first (earliest position) time.
      if (!(t.track_id in times)) times[t.track_id] = at;
      addedAt.set(t.playlist_id, times);
    }
  }
  return { trackIds, addedAt };
}

/** Playlist ids per `playlist_tracks` request (keeps the URL short). */
const PLAYLIST_CHUNK = 100;

/** Track rows of the given playlists only, in chunks. */
async function playlistTracksOf(
  client: SupabaseClient,
  playlistIds: readonly string[],
): Promise<PlaylistTrackRow[]> {
  const out: PlaylistTrackRow[] = [];
  for (let i = 0; i < playlistIds.length; i += PLAYLIST_CHUNK) {
    out.push(
      ...(await pageAll<PlaylistTrackRow>(
        client,
        'playlist_tracks',
        'playlist_id,position,track_id,added_at',
        ['playlist_id', 'position'],
        undefined,
        { column: 'playlist_id', values: playlistIds.slice(i, i + PLAYLIST_CHUNK) },
      )),
    );
  }
  return out;
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const ms = (value: string) => Date.parse(value);

export function toLibraryRow(i: SyncLibraryItem): LibraryRow {
  // Every key is sent so a tombstone clears the metadata of a live row.
  const t = i.deletedAt ? undefined : i.track;
  return {
    track_id: i.trackId,
    provider_id: t?.providerId ?? null,
    title: t?.title ?? null,
    artist: t?.artist ?? null,
    album: t?.album ?? null,
    year: t?.year ?? null,
    genre: t?.genre ?? null,
    duration_sec: t?.durationSec ?? null,
    art_url: t?.artUrl ?? null,
    isrc: t?.isrc ?? null,
    spotify_id: t?.spotifyId ?? null,
    source_site: t?.sourceSite ?? null,
    source_url: t?.sourceUrl ?? null,
    source_id: t?.sourceId ?? null,
    saved: !i.deletedAt && i.saved,
    saved_at: !i.deletedAt && i.saved && i.savedAt ? iso(i.savedAt) : null,
    updated_at: iso(i.updatedAt),
    deleted_at: i.deletedAt ? iso(i.deletedAt) : null,
  };
}

export function fromLibraryRow(r: LibraryRow): SyncLibraryItem {
  const item: SyncLibraryItem = {
    trackId: r.track_id,
    saved: r.saved,
    updatedAt: ms(r.updated_at),
  };
  if (r.saved_at) item.savedAt = ms(r.saved_at);
  if (r.deleted_at) {
    item.deletedAt = ms(r.deleted_at);
    item.saved = false;
    return item;
  }
  if (r.provider_id && r.title !== null && r.artist !== null) {
    // Nulls are dropped so content hashes match the local projection.
    const t: SyncTrack = {
      id: r.track_id,
      providerId: r.provider_id,
      title: r.title,
      artist: r.artist,
    };
    if (r.album) t.album = r.album;
    if (r.year !== null) t.year = r.year;
    if (r.genre) t.genre = r.genre;
    if (r.duration_sec !== null) t.durationSec = r.duration_sec;
    if (r.art_url) t.artUrl = r.art_url;
    if (r.isrc) t.isrc = r.isrc;
    if (r.spotify_id) t.spotifyId = r.spotify_id;
    if (r.source_url) {
      t.sourceUrl = r.source_url;
      if (r.source_site) t.sourceSite = r.source_site;
      if (r.source_id) t.sourceId = r.source_id;
    }
    item.track = t;
  }
  return item;
}

export function fromPlaylistRow(
  r: PlaylistRow,
  trackIds: string[],
  addedAt?: Record<string, number>,
): SyncPlaylist {
  const p: SyncPlaylist = {
    id: r.id,
    name: r.name,
    visibility: r.visibility,
    autoDownload: r.auto_download,
    trackIds,
    createdAt: ms(r.created_at),
    updatedAt: ms(r.updated_at),
  };
  if (r.deleted_at) p.deletedAt = ms(r.deleted_at);
  else if (addedAt && Object.keys(addedAt).length) p.addedAt = addedAt;
  return p;
}

const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

export function toSessionRow(s: SyncImportSession): ImportSessionRow {
  // A tombstone carries no metadata (kind and label are nullable then).
  const live = !s.deletedAt;
  return {
    id: s.id,
    kind: live ? s.kind : null,
    label: live ? s.label.slice(0, MAX_SESSION_LABEL) || 'Import' : null,
    created_at: iso(s.createdAt),
    added: live ? count(s.added) : 0,
    skipped: live ? count(s.skipped) : 0,
    failed: live ? count(s.failed) : 0,
    track_ids: live ? s.trackIds.slice(0, MAX_SESSION_TRACKS) : [],
    updated_at: iso(s.updatedAt),
    deleted_at: s.deletedAt ? iso(s.deletedAt) : null,
  };
}

/** Untrusted row: null when a live row is malformed. */
export function fromSessionRow(r: ImportSessionRow): SyncImportSession | null {
  const updatedAt = ms(r.updated_at);
  const createdAt = ms(r.created_at);
  if (!Number.isFinite(updatedAt)) return null;
  if (r.deleted_at)
    return {
      id: r.id,
      kind: 'files',
      label: '',
      createdAt: Number.isFinite(createdAt) ? createdAt : updatedAt,
      added: 0,
      skipped: 0,
      failed: 0,
      trackIds: [],
      updatedAt,
      deletedAt: ms(r.deleted_at),
    };
  if (!r.kind || !SESSION_KINDS.has(r.kind) || !r.label || !Number.isFinite(createdAt))
    return null;
  return {
    id: r.id,
    kind: r.kind,
    label: r.label,
    createdAt,
    added: count(r.added),
    skipped: count(r.skipped),
    failed: count(r.failed),
    trackIds: (r.track_ids ?? []).filter((id): id is string => typeof id === 'string'),
    updatedAt,
  };
}
