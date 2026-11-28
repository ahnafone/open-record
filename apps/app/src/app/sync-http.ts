import {
  EXCLUSION_WINDOW_MS,
  ExclusionSyncPort,
  PlayCountsPort,
  StackFullError,
  StackSyncPort,
  SyncPort,
  type SyncExclusion,
  type SyncImportSession,
  type SyncPlaylist,
  type SyncPlayCount,
  type SyncPlayIncrement,
  type SyncSnapshot,
  type SyncStackEntry,
  type SyncStackMove,
  type SyncStackPushResult,
  type SyncTrack,
} from '@open-record/state';
import {
  createDefaultTransport,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
} from '@open-record/providers/remote';
import type { SupabaseAuth } from './supabase-auth';
import {
  fromRow as fromPlayCountRow,
  fromTotalRow,
  toPayload,
  type PlayCountRow,
  type PlayCountTotalRow,
} from './supabase-play-counts';
import {
  fromLibraryRow,
  fromPlaylistRow,
  fromSessionRow,
  groupPlaylistTracks,
  iso,
  toLibraryRow,
  toSessionRow,
  type ImportSessionRow,
  type LibraryRow,
  type PlaylistRow,
  type PlaylistTrackRow,
} from './supabase-sync';

/**
 * Account sync over the download server's `/sync/*` routes (docs/sync-api.md),
 * used when the server reports `sync: 'server'`. The same ports as the Supabase
 * ones (`supabase-*.ts`); the Supabase session is only the bearer token here.
 */

/** What the server calls need from sign-in: the session token and one refresh. */
export type SyncAuth = Pick<SupabaseAuth, 'sharedClient' | 'accessToken' | 'refreshAccessToken'>;

const TIMEOUT_MS = 60_000;
/** Body budget per request; the server caps a push at 8 MiB. */
const BATCH_BYTES = 6 * 1024 * 1024;
/** Per-request caps from docs/sync-api.md. */
const LIBRARY_PER_PUSH = 500;
const PLAYLISTS_PER_PUSH = 100;
const SESSIONS_PER_PUSH = 200;
const STACK_UPSERTS = 500;
const STACK_MOVES = 2000;
const STACK_REMOVES = 2000;
const EXCLUSIONS_PER_RECORD = 2000;
/**
 * Plays per record call (server cap 1000). Never below the store's flush chunk
 * (500): a flush must not split across calls, or a failed later call would
 * re-count the earlier plays.
 */
const PLAYS_PER_RECORD = 1000;

const SESSION_EXPIRED = 'Your session expired. Sign in again to sync.';

export interface SyncHttpOptions {
  /** The download server's base URL ('' when none). */
  baseUrl(): Promise<string>;
  auth: SyncAuth;
  /** Test seam; defaults to the platform transport. */
  transport?: HttpTransport;
}

export interface SyncCall {
  query?: Record<string, string>;
  body?: unknown;
  /** Non-2xx statuses the caller handles itself (returned instead of thrown). */
  ok?: readonly number[];
  /**
   * Use this bearer token as given (no session lookup, no refresh retry). For a
   * call made after the account is gone, with a token captured before.
   */
  token?: string;
}

export interface SyncResponse {
  status: number;
  data: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function queryString(query?: Record<string, string>): string {
  const parts = Object.entries(query ?? {}).map(
    ([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`,
  );
  return parts.length ? `?${parts.join('&')}` : '';
}

/** A whole number of seconds from a `Retry-After` header, or null. */
function retryAfterSeconds(headers: Record<string, string> | undefined): number | null {
  const value = Number(headers?.['retry-after']);
  return Number.isFinite(value) && value > 0 ? Math.ceil(value) : null;
}

/**
 * The error a refused call throws; its message is shown in the sync status.
 * Friendly messages for the statuses the server documents (413, 422 quota,
 * 409, 429 with `Retry-After`); anything else names the status.
 */
function failure(
  status: number,
  data: unknown,
  headers?: Record<string, string>,
): Error {
  const body = isRecord(data) ? data : {};
  const error = typeof body['error'] === 'string' ? body['error'] : '';
  if (status === 403 && error === 'account-required')
    return new Error('Sign in with an account to sync.');
  if (status === 413) return new Error('The sync data is too large for the server.');
  if (status === 409) return new Error('The sync server reported a conflict. Sync will retry.');
  if (status === 422 && error === 'quota-exceeded') {
    const quota = typeof body['quota'] === 'string' && body['quota'] ? body['quota'] : null;
    const limit = typeof body['limit'] === 'number' ? body['limit'] : null;
    if (quota && limit !== null)
      return new Error(`Sync limit reached for ${quota} (${limit}).`);
    return new Error('Sync limit reached.');
  }
  if (status === 429) {
    const wait = retryAfterSeconds(headers);
    return new Error(
      wait
        ? `Too many sync requests. Try again in ${wait} s.`
        : 'Too many sync requests. Sync will retry shortly.',
    );
  }
  if (status === 400) {
    const detail = typeof body['detail'] === 'string' ? body['detail'] : '';
    return new Error(`The server refused the sync data${detail ? `: ${detail}` : '.'}`);
  }
  return new Error(`The sync server failed (${status}).`);
}

/**
 * Authenticated JSON client for `/sync/*`. The Supabase access token is the
 * bearer; a `401` refreshes the session once and retries. Any other refused
 * status throws (except those named in `ok`).
 */
export class SyncHttp {
  private readonly transport: HttpTransport;

  constructor(private readonly options: SyncHttpOptions) {
    this.transport = options.transport ?? createDefaultTransport();
  }

  async request(
    method: HttpRequest['method'],
    path: string,
    call: SyncCall = {},
  ): Promise<SyncResponse> {
    const base = (await this.options.baseUrl()).trim().replace(/\/+$/, '');
    if (!base) throw new Error('No download server is set up for sync.');
    const url = `${base}${path}${queryString(call.query)}`;
    if (call.token) {
      const res = await this.send(method, url, call.token, call.body);
      return this.accept(res, call);
    }
    let token = await this.options.auth.accessToken();
    if (!token) throw new Error('Sign in to sync.');
    let res = await this.send(method, url, token, call.body);
    if (res.status === 401) {
      token = await this.options.auth.refreshAccessToken();
      if (!token) throw new Error(SESSION_EXPIRED);
      res = await this.send(method, url, token, call.body);
      if (res.status === 401) throw new Error(SESSION_EXPIRED);
    }
    return this.accept(res, call);
  }

  private accept(res: HttpResponse, call: SyncCall): SyncResponse {
    const accepted =
      (res.status >= 200 && res.status < 300) || (call.ok?.includes(res.status) ?? false);
    if (!accepted) throw failure(res.status, res.data, res.headers);
    return { status: res.status, data: res.data };
  }

  /** The response body as an object (`{}` when empty). */
  async json<T>(method: HttpRequest['method'], path: string, call?: SyncCall): Promise<T> {
    const res = await this.request(method, path, call);
    return (res.data ?? {}) as T;
  }

  /**
   * `DELETE /sync/account-data`: the signed-in user's sync data on the server.
   * Pass the token captured before the account was deleted (see `SupabaseAuth.deleteAccount`).
   */
  async deleteAccountData(token?: string): Promise<void> {
    await this.request('DELETE', '/sync/account-data', { ok: [204], token });
  }

  private send(
    method: HttpRequest['method'],
    url: string,
    token: string,
    body: unknown,
  ) {
    return this.transport.request({
      method,
      url,
      headers: { accept: 'application/json', authorization: `Bearer ${token}` },
      body,
      timeoutMs: TIMEOUT_MS,
    });
  }
}

/**
 * Splits `items` into runs of at most `max` items (and, with `bytesOf`, of at
 * most BATCH_BYTES as JSON). An empty input gives no batches.
 */
function batches<T>(
  items: readonly T[],
  max: number,
  bytesOf?: (item: T) => number,
): T[][] {
  const out: T[][] = [];
  let current: T[] = [];
  let used = 0;
  for (const item of items) {
    const size = bytesOf ? bytesOf(item) : 0;
    if (current.length && (current.length >= max || used + size > BATCH_BYTES)) {
      out.push(current);
      current = [];
      used = 0;
    }
    current.push(item);
    used += size;
  }
  if (current.length) out.push(current);
  return out;
}

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** The signed-in Supabase user id (local session read, works offline). */
async function accountId(auth: SyncAuth): Promise<string | null> {
  const client = await auth.sharedClient();
  if (!client) return null;
  const { data } = await client.auth.getSession();
  return data.session?.user.id ?? null;
}

/** `POST /sync/push` playlist entry: the row plus its ordered track list. */
function toPlaylistBody(p: SyncPlaylist) {
  // A tombstone keeps no tracks; its name is a placeholder (the column requires one).
  const trackIds = p.deletedAt ? [] : p.trackIds;
  return {
    id: p.id,
    name: p.name || 'Deleted playlist',
    visibility: p.visibility,
    auto_download: p.autoDownload,
    created_at: iso(p.createdAt),
    updated_at: iso(p.updatedAt),
    deleted_at: p.deletedAt ? iso(p.deletedAt) : null,
    track_ids: trackIds,
    // Aligned with track_ids; null where the add date is unknown.
    added_at: trackIds.map((id) => {
      const at = p.addedAt?.[id];
      return at !== undefined && Number.isFinite(at) && at > 0 ? iso(at) : null;
    }),
  };
}

interface PullBody {
  library?: LibraryRow[];
  playlists?: PlaylistRow[];
  playlistTracks?: PlaylistTrackRow[];
  importSessions?: ImportSessionRow[];
  /** Server clock (ISO) when the snapshot was read; see `SyncSnapshot.cursor`. */
  cursor?: unknown;
}

/** Library, playlists and import history on `/sync/pull` and `/sync/push`. */
export class HttpSyncPort extends SyncPort {
  constructor(
    private readonly http: SyncHttp,
    private readonly auth: SyncAuth,
  ) {
    super();
  }

  userId(): Promise<string | null> {
    return accountId(this.auth);
  }

  async head(): Promise<string | null> {
    const body = await this.http.json<{ updatedAt?: unknown }>('GET', '/sync/head');
    return typeof body.updatedAt === 'string' ? body.updatedAt : null;
  }

  async pull(options?: { since?: string }): Promise<SyncSnapshot> {
    const since = options?.since;
    const body = await this.http.json<PullBody>('GET', '/sync/pull', {
      query: since ? { since } : undefined,
    });
    const { trackIds, addedAt } = groupPlaylistTracks(body.playlistTracks ?? []);
    const cursor = typeof body.cursor === 'string' && Number.isFinite(Date.parse(body.cursor))
      ? body.cursor
      : undefined;
    return {
      library: (body.library ?? []).map((r) => fromLibraryRow(r)),
      playlists: (body.playlists ?? []).map((p) =>
        fromPlaylistRow(p, trackIds.get(p.id) ?? [], addedAt.get(p.id)),
      ),
      importSessions: (body.importSessions ?? []).flatMap((r) => fromSessionRow(r) ?? []),
      ...(cursor ? { cursor } : {}),
    };
  }

  async push(changes: SyncSnapshot): Promise<void> {
    // Same order as the Supabase port: library, playlists, then import history.
    for (const library of batches(changes.library.map((i) => toLibraryRow(i)), LIBRARY_PER_PUSH))
      await this.http.request('POST', '/sync/push', { body: { library } });
    for (const playlists of batches(
      changes.playlists.map(toPlaylistBody),
      PLAYLISTS_PER_PUSH,
      jsonBytes,
    ))
      await this.http.request('POST', '/sync/push', { body: { playlists } });
    for (const importSessions of batches(
      changes.importSessions.map((s: SyncImportSession) => toSessionRow(s)),
      SESSIONS_PER_PUSH,
      jsonBytes,
    ))
      await this.http.request('POST', '/sync/push', { body: { importSessions } });
  }
}

interface StackRow {
  entry_id: string;
  position: number;
  track: unknown;
}

/** Your Stack on `/sync/stack`: one entry per row, the cap enforced by the server. */
export class HttpStackSync extends StackSyncPort {
  constructor(
    private readonly http: SyncHttp,
    private readonly auth: SyncAuth,
  ) {
    super();
  }

  userId(): Promise<string | null> {
    return accountId(this.auth);
  }

  async pull(): Promise<SyncStackEntry[]> {
    const body = await this.http.json<{ stack?: StackRow[] }>('GET', '/sync/stack');
    const out: SyncStackEntry[] = [];
    for (const r of body.stack ?? []) {
      // Untrusted: a row whose track is not an object is left for the store to drop.
      if (!r.track || typeof r.track !== 'object') continue;
      out.push({ entryId: r.entry_id, position: r.position, track: r.track as SyncTrack });
    }
    return out;
  }

  async push(changes: {
    upsert: SyncStackEntry[];
    move: SyncStackMove[];
    remove: string[];
  }): Promise<SyncStackPushResult> {
    // Removes first (they free cap room), then upserts, then moves: the
    // server applies one request in that order, and the Supabase port does
    // the same across its writes.
    for (const remove of batches(changes.remove, STACK_REMOVES))
      await this.http.request('POST', '/sync/stack', { body: { remove } });
    const rejected = new Set<string>();
    const full: string[] = [];
    const upserts = changes.upsert.map((e) => ({
      entry_id: e.entryId,
      position: e.position,
      track: e.track,
    }));
    for (const upsert of batches(upserts, STACK_UPSERTS)) {
      // 409 `stack_full`: this batch's new entries that did not fit are in `full`.
      const res = await this.http.request('POST', '/sync/stack', { body: { upsert }, ok: [409] });
      const body = (res.data ?? {}) as { rejected?: unknown; full?: unknown };
      for (const id of strings(body.rejected)) rejected.add(id);
      full.push(...strings(body.full));
    }
    // Over the cap: the moves wait for the caller's retry (the server skips them too).
    if (full.length) throw new StackFullError(full);
    const moves = changes.move.map((m) => ({ entry_id: m.entryId, position: m.position }));
    for (const move of batches(moves, STACK_MOVES))
      await this.http.request('POST', '/sync/stack', { body: { move } });
    return { rejected: [...rejected] };
  }
}

/** Recent exclusions on `/sync/exclusions`, inside the 12-hour window. */
export class HttpExclusionSync extends ExclusionSyncPort {
  constructor(private readonly http: SyncHttp) {
    super();
  }

  async pull(): Promise<Record<string, number>> {
    const since = new Date(Date.now() - EXCLUSION_WINDOW_MS).toISOString();
    const body = await this.http.json<{
      exclusions?: { track_id?: unknown; excluded_at?: unknown }[];
    }>('GET', '/sync/exclusions', { query: { since } });
    const out: Record<string, number> = {};
    for (const r of body.exclusions ?? []) {
      const at = typeof r.excluded_at === 'string' ? Date.parse(r.excluded_at) : NaN;
      // Untrusted: a row without a usable id or time is left out.
      if (typeof r.track_id !== 'string' || !Number.isFinite(at)) continue;
      out[r.track_id] = Math.max(out[r.track_id] ?? 0, at);
    }
    return out;
  }

  async push(items: Array<SyncExclusion>): Promise<void> {
    for (const batch of batches(items, EXCLUSIONS_PER_RECORD))
      await this.http.request('POST', '/sync/exclusions', {
        body: { exclusions: batch.map((i) => ({ track_id: i.trackId, at: i.at })) },
      });
  }
}

/** Additive play counts on `/sync/play-counts`: the server adds the increments. */
export class HttpPlayCounts extends PlayCountsPort {
  constructor(
    private readonly http: SyncHttp,
    private readonly auth: SyncAuth,
  ) {
    super();
  }

  userId(): Promise<string | null> {
    return accountId(this.auth);
  }

  async pull(): Promise<SyncPlayCount[]> {
    const body = await this.http.json<{ playCounts?: PlayCountRow[] }>(
      'GET',
      '/sync/play-counts',
    );
    return (body.playCounts ?? []).flatMap((r) => fromPlayCountRow(r) ?? []);
  }

  async record(plays: readonly SyncPlayIncrement[]): Promise<SyncPlayCount[]> {
    // Keyed by track so a track split across batches resolves to its latest total.
    const totals = new Map<string, SyncPlayCount>();
    for (const batch of batches(plays, PLAYS_PER_RECORD)) {
      const body = await this.http.json<{ totals?: PlayCountTotalRow[] }>(
        'POST',
        '/sync/play-counts/record',
        { body: { plays: batch.map((p) => toPayload(p)) } },
      );
      for (const r of body.totals ?? []) {
        const item = fromTotalRow(r);
        if (item) totals.set(item.trackId, item);
      }
    }
    return [...totals.values()];
  }
}
