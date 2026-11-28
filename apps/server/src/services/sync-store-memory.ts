import {
  SYNC_LIMITS,
  SyncQuotaError,
  resolveQuotas,
  type ExclusionItem,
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

/** A row plus its server stamp (synced_at, epoch ms). The stamp is never returned. */
interface Stamped<T> {
  row: T;
  synced: number;
}

/** Per-account state. Keys are the rows' own primary keys. */
interface Account {
  library: Map<string, Stamped<LibraryRow>>;
  playlists: Map<string, Stamped<PlaylistRow>>;
  /** playlist id -> ordered rows (position 0..n-1). */
  playlistTracks: Map<string, PlaylistTrackRow[]>;
  sessions: Map<string, Stamped<ImportSessionRow>>;
  /** track id -> totals row, plus the server clock (epoch ms). */
  plays: Map<string, { row: PlayCountRow; updatedAt: number }>;
  stack: Map<string, StackRow>;
  /** track id -> excluded_at and the server stamp (epoch ms). */
  exclusions: Map<string, { at: number; synced: number }>;
}

const emptyAccount = (): Account => ({
  library: new Map(),
  playlists: new Map(),
  playlistTracks: new Map(),
  sessions: new Map(),
  plays: new Map(),
  stack: new Map(),
  exclusions: new Map(),
});

/** Epoch ms of a read cursor; -Infinity for a full read. */
const fromCursor = (since: string | null): number => (since === null ? -Infinity : ms(since));

/**
 * In-memory SyncStore for route tests. It applies the same rules as the Postgres
 * store (services/sync-store-pg.ts): last-write-wins on the client clock, the
 * server stamp for the pull cursor, additive counts, the stack cap, the exclusion
 * window and the account quotas. Not for production: nothing survives a restart.
 */
export class MemorySyncStore implements SyncStore {
  private readonly accounts = new Map<string, Account>();
  private readonly quotas: SyncQuotas;
  /** Last stamp handed out: stamps are strictly increasing, so a cursor splits writes exactly. */
  private lastStamp = 0;

  constructor(quotas: Partial<SyncQuotas> = {}) {
    this.quotas = resolveQuotas(quotas);
  }

  private account(userId: string): Account {
    let acc = this.accounts.get(userId);
    if (!acc) {
      acc = emptyAccount();
      this.accounts.set(userId, acc);
    }
    return acc;
  }

  private stamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  async head(userId: string): Promise<string | null> {
    const acc = this.account(userId);
    let newest = 0;
    let any = false;
    for (const s of [...acc.library.values(), ...acc.playlists.values(), ...acc.sessions.values()]) {
      any = true;
      newest = Math.max(newest, s.synced);
    }
    return any ? iso(newest) : null;
  }

  async pull(userId: string, since: string | null): Promise<SyncPull> {
    const acc = this.account(userId);
    const cursor = iso(this.stamp());
    const from = fromCursor(since);
    const playlists = [...acc.playlists.values()].filter((s) => s.synced >= from);
    const liveIds = new Set(playlists.filter((s) => !s.row.deleted_at).map((s) => s.row.id));
    return {
      library: [...acc.library.values()].filter((s) => s.synced >= from).map((s) => ({ ...s.row })),
      playlists: playlists.map((s) => ({ ...s.row })),
      playlistTracks: [...liveIds].flatMap((id) =>
        (acc.playlistTracks.get(id) ?? []).map((t) => ({ ...t })),
      ),
      importSessions: [...acc.sessions.values()]
        .filter((s) => s.synced >= from)
        .map((s) => ({ ...s.row })),
      cursor,
    };
  }

  async pushLibrary(userId: string, rows: LibraryRow[]): Promise<void> {
    const acc = this.account(userId);
    const fresh = rows.filter((r) => !acc.library.has(r.track_id)).length;
    if (acc.library.size + fresh > this.quotas.libraryRows) {
      throw new SyncQuotaError('libraryRows', this.quotas.libraryRows);
    }
    const synced = this.stamp();
    for (const row of rows) {
      const prev = acc.library.get(row.track_id);
      if (!prev || ms(row.updated_at) >= ms(prev.row.updated_at)) {
        acc.library.set(row.track_id, { row: { ...row }, synced });
      }
    }
  }

  async pushPlaylists(
    userId: string,
    rows: PlaylistPush[],
  ): Promise<{ id: string; applied: boolean }[]> {
    const acc = this.account(userId);
    // Work on copies: a quota error leaves the account as it was (all or nothing).
    const playlists = new Map(acc.playlists);
    const tracksById = new Map(acc.playlistTracks);
    let playlistCount = playlists.size;
    let trackCount = 0;
    for (const tracks of tracksById.values()) trackCount += tracks.length;

    const synced = this.stamp();
    const results: { id: string; applied: boolean }[] = [];
    for (const p of rows) {
      const prev = playlists.get(p.id);
      // Strictly later than the stored row: an equal clock is ignored (push_playlist).
      if (prev && ms(prev.row.updated_at) >= ms(p.updated_at)) {
        results.push({ id: p.id, applied: false });
        continue;
      }
      if (!prev) {
        playlistCount += 1;
        if (playlistCount > this.quotas.playlists) {
          throw new SyncQuotaError('playlists', this.quotas.playlists);
        }
      }
      const oldTracks = tracksById.get(p.id)?.length ?? 0;
      const newTracks = p.deleted_at ? [] : p.track_ids;
      trackCount += newTracks.length - oldTracks;
      if (trackCount > this.quotas.playlistTracks) {
        throw new SyncQuotaError('playlistTracks', this.quotas.playlistTracks);
      }

      playlists.set(p.id, {
        row: {
          id: p.id,
          name: p.name,
          visibility: p.visibility,
          auto_download: p.auto_download,
          created_at: prev?.row.created_at ?? p.created_at,
          updated_at: p.updated_at,
          deleted_at: p.deleted_at,
        },
        synced,
      });
      tracksById.set(
        p.id,
        newTracks.map((trackId, position) => ({
          playlist_id: p.id,
          position,
          track_id: trackId,
          added_at: p.added_at[position] ?? null,
        })),
      );
      results.push({ id: p.id, applied: true });
    }
    acc.playlists = playlists;
    acc.playlistTracks = tracksById;
    return results;
  }

  async pushSessions(userId: string, rows: ImportSessionRow[]): Promise<void> {
    const acc = this.account(userId);
    // Only rows that apply (stored updated_at <= incoming) change the totals.
    let sessionCount = acc.sessions.size;
    let trackCount = 0;
    for (const s of acc.sessions.values()) trackCount += s.row.track_ids.length;
    for (const r of rows) {
      const prev = acc.sessions.get(r.id);
      if (!prev) sessionCount += 1;
      if (prev && ms(prev.row.updated_at) > ms(r.updated_at)) continue;
      trackCount += r.track_ids.length - (prev?.row.track_ids.length ?? 0);
    }
    if (sessionCount > this.quotas.importSessions) {
      throw new SyncQuotaError('importSessions', this.quotas.importSessions);
    }
    if (trackCount > this.quotas.importSessionTracks) {
      throw new SyncQuotaError('importSessionTracks', this.quotas.importSessionTracks);
    }

    const synced = this.stamp();
    for (const row of rows) {
      const prev = acc.sessions.get(row.id);
      if (!prev || ms(row.updated_at) >= ms(prev.row.updated_at)) {
        acc.sessions.set(row.id, { row: { ...row }, synced });
      }
    }
  }

  async playCounts(userId: string): Promise<PlayCountRow[]> {
    return [...this.account(userId).plays.values()].map((p) => ({ ...p.row }));
  }

  async recordPlays(userId: string, plays: PlayIncrement[], now: number): Promise<PlayTotal[]> {
    const acc = this.account(userId);
    const fresh = new Set(plays.map((p) => p.track_id).filter((id) => !acc.plays.has(id)));
    if (acc.plays.size + fresh.size > this.quotas.playCounts) {
      throw new SyncQuotaError('playCounts', this.quotas.playCounts);
    }
    const totals: PlayTotal[] = [];
    for (const p of plays) {
      const { firstPlayedAt, lastPlayedAt, count, ...meta } = p;
      const prev = acc.plays.get(p.track_id);
      let row: PlayCountRow;
      if (!prev) {
        row = {
          ...meta,
          count,
          first_played_at: iso(firstPlayedAt),
          last_played_at: iso(lastPlayedAt),
        };
      } else {
        // Metadata already stored wins; the batch only fills the nulls.
        const filled: Record<string, unknown> = { ...prev.row };
        for (const key of Object.keys(meta) as (keyof typeof meta)[]) {
          if (filled[key] === null || filled[key] === undefined) filled[key] = meta[key];
        }
        row = {
          ...(filled as unknown as PlayCountRow),
          count: prev.row.count + count,
          first_played_at: iso(Math.min(ms(prev.row.first_played_at), firstPlayedAt)),
          last_played_at: iso(Math.max(ms(prev.row.last_played_at), lastPlayedAt)),
        };
      }
      acc.plays.set(p.track_id, { row, updatedAt: now });
      totals.push({
        track_id: row.track_id,
        count: row.count,
        first_played_at: row.first_played_at,
        last_played_at: row.last_played_at,
      });
    }
    // One total per track, sorted by track id as the RPC returns them.
    const byId = new Map(totals.map((t) => [t.track_id, t]));
    return [...byId.values()].sort((a, b) => (a.track_id < b.track_id ? -1 : 1));
  }

  async stack(userId: string): Promise<StackRow[]> {
    return [...this.account(userId).stack.values()]
      .sort((a, b) => a.position - b.position || (a.entry_id < b.entry_id ? -1 : 1))
      .map(({ entry_id, position, track }) => ({ entry_id, position, track }));
  }

  async pushStack(userId: string, change: StackChange): Promise<StackResult> {
    const acc = this.account(userId);
    for (const id of change.remove) acc.stack.delete(id);

    const full: string[] = [];
    for (const row of change.upsert) {
      if (acc.stack.has(row.entry_id)) {
        acc.stack.set(row.entry_id, { ...row });
        continue;
      }
      if (acc.stack.size >= SYNC_LIMITS.stackCap) {
        full.push(row.entry_id);
        continue;
      }
      acc.stack.set(row.entry_id, { ...row });
    }
    // Moves wait for the caller's retry when the cap refused any entry.
    if (!full.length) {
      for (const move of change.move) {
        const row = acc.stack.get(move.entry_id);
        if (row) acc.stack.set(move.entry_id, { ...row, position: move.position });
      }
    }
    // Refusals for other reasons are decided by the route before the store runs.
    return { rejected: [], full };
  }

  async exclusions(userId: string, since: string | null, now: number): Promise<ExclusionPull> {
    const acc = this.account(userId);
    const cursor = iso(this.stamp());
    const cutoff = now - SYNC_LIMITS.exclusionWindowMs;
    const from = fromCursor(since);
    const exclusions = [...acc.exclusions]
      .filter(([, e]) => e.at >= cutoff && e.synced >= from)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([track_id, e]) => ({ track_id, excluded_at: iso(e.at) }));
    return { exclusions, cursor };
  }

  async recordExclusions(userId: string, items: ExclusionItem[], now: number): Promise<void> {
    const acc = this.account(userId);
    const synced = this.stamp();
    for (const item of items) {
      const prev = acc.exclusions.get(item.track_id);
      acc.exclusions.set(item.track_id, {
        at: Math.max(prev?.at ?? 0, item.excluded_at),
        synced,
      });
    }
    const cutoff = now - SYNC_LIMITS.exclusionWindowMs;
    for (const [trackId, e] of acc.exclusions) {
      if (e.at < cutoff) acc.exclusions.delete(trackId);
    }
    // Keep the newest exclusionCap rows (ties by track id), evict the rest.
    const ranked = [...acc.exclusions].sort(([ai, a], [bi, b]) =>
      b.at !== a.at ? b.at - a.at : ai < bi ? -1 : ai > bi ? 1 : 0,
    );
    for (const [trackId] of ranked.slice(SYNC_LIMITS.exclusionCap)) {
      acc.exclusions.delete(trackId);
    }
  }

  async deleteAccountData(userId: string): Promise<void> {
    this.accounts.delete(userId);
  }

  /** Nothing to release: the store is plain memory. */
  close(): Promise<void> {
    return Promise.resolve();
  }
}
