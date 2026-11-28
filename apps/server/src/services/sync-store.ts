import type {
  ExclusionItem,
  ExclusionRow,
  ImportSessionRow,
  LibraryRow,
  PlayCountRow,
  PlayIncrement,
  PlaylistPush,
  PlaylistRow,
  PlaylistTrackRow,
  StackRow,
} from './sync-rows';

/** Every write and read is already scoped to one account by the caller. */
export interface SyncPull {
  library: LibraryRow[];
  playlists: PlaylistRow[];
  playlistTracks: PlaylistTrackRow[];
  importSessions: ImportSessionRow[];
  /**
   * Server clock (ISO) taken at the start of the read snapshot. Store it and send it
   * back as `since` (minus the client's overlap). Not a client time.
   */
  cursor: string;
}

export interface ExclusionPull {
  exclusions: ExclusionRow[];
  /** Server clock at the start of the read snapshot, as in SyncPull. */
  cursor: string;
}

/** A stack write, already validated and deduplicated by the route. */
export interface StackChange {
  upsert: StackRow[];
  move: { entry_id: string; position: number }[];
  remove: string[];
}

export interface StackResult {
  /** Upserted entries the store refused for a reason other than the cap. */
  rejected: string[];
  /** Upserted entries refused because the stack is at its cap. */
  full: string[];
}

export interface PlayTotal {
  track_id: string;
  count: number;
  first_played_at: string;
  last_played_at: string;
}

/**
 * Storage behind the /sync routes. Two implementations: `createPgSyncStore`
 * (the server's Postgres) and `MemorySyncStore` (route tests). Both apply the
 * same rules; the Supabase RPCs they port are noted on each method.
 *
 * Two clocks, never mixed:
 * - `updated_at` is the client's clock. It only decides last-write-wins.
 * - `synced_at` is the server's clock, stamped on every write (insert, update,
 *   tombstone, replace). It alone drives the pull cursor (`since`).
 *
 * `userId` is always the verified JWT subject. Rows of other users are never
 * visible to, or changed by, a call.
 */
export interface SyncStore {
  /**
   * Newest server stamp (synced_at) across library, playlists and import
   * sessions, or null when empty. Play counts and exclusions are not included.
   */
  head(userId: string): Promise<string | null>;
  /**
   * Rows with synced_at >= since (tombstones included), or every row when `since`
   * is null. Playlist tracks come for the changed live playlists. Returns the
   * server cursor of the read.
   */
  pull(userId: string, since: string | null): Promise<SyncPull>;
  /**
   * Library upserts, last-write-wins: a row applies when its updated_at >= the
   * stored one. Throws SyncQuotaError when new rows would pass the library quota.
   */
  pushLibrary(userId: string, rows: LibraryRow[]): Promise<void>;
  /**
   * push_playlist() per playlist, in order: applies when updated_at is later
   * than the stored one; replaces the ordered track list (none for a tombstone).
   * All or nothing: throws SyncQuotaError (and writes nothing) past the playlist quotas.
   */
  pushPlaylists(userId: string, rows: PlaylistPush[]): Promise<{ id: string; applied: boolean }[]>;
  /**
   * Import sessions upserts, last-write-wins like the library. Throws SyncQuotaError
   * past the session quotas.
   */
  pushSessions(userId: string, rows: ImportSessionRow[]): Promise<void>;
  /** Every play count of the account. */
  playCounts(userId: string): Promise<PlayCountRow[]>;
  /** record_plays(): adds the increments and returns the totals of the touched tracks. */
  recordPlays(userId: string, plays: PlayIncrement[], now: number): Promise<PlayTotal[]>;
  /** Your Stack, in play order (position, then entry_id). */
  stack(userId: string): Promise<StackRow[]>;
  /**
   * Removes, then upserts up to the cap (refused rows reported), then moves.
   * Moves are skipped when any upsert hit the cap, so the caller retries them.
   */
  pushStack(userId: string, change: StackChange): Promise<StackResult>;
  /**
   * Exclusions inside the 12-hour window (excluded_at >= now - 12 h). With `since`,
   * only rows with synced_at >= since. Returns the server cursor of the read.
   */
  exclusions(userId: string, since: string | null, now: number): Promise<ExclusionPull>;
  /** record_exclusions(): keeps the later time per track, drops rows past the window, applies the cap. */
  recordExclusions(userId: string, items: ExclusionItem[], now: number): Promise<void>;
  /** Deletes every sync row of the account (the auth user is removed on the Supabase side). */
  deleteAccountData(userId: string): Promise<void>;
  /** Releases connections. */
  close(): Promise<void>;
}
