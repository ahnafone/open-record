import type { FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import postgres, { type Sql } from 'postgres';
import { buildApp } from '../app';
import { loadConfig } from '../config';
import { SYNC_LIMITS, type SyncQuotas } from '../services/sync-rows';
import { MemorySyncStore } from '../services/sync-store-memory';
import { createPgSyncStore, type PgSyncStore } from '../services/sync-store-pg';
import type { SyncStore } from '../services/sync-store';
import type { PlaylistPush } from '../services/sync-rows';

const TOKEN = 'test-token-0123456789abcdef';
const SECRET = 'super-secret-jwt-token-with-at-least-32-characters';
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-02T00:00:00.000Z';
const BASE_ENV = { OPEN_RECORD_TOKEN: TOKEN, SUPABASE_JWT_SECRET: SECRET };
/**
 * The Postgres suite runs migrations in TEST_DATABASE_URL and deletes the rows of
 * its two fixed test user ids there. It is read from TEST_DATABASE_URL (not
 * DATABASE_URL), so an exported DATABASE_URL never starts it, and only a database
 * whose name looks like a scratch one is accepted (ALLOW_PG_TESTS=1 overrides).
 */
const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL'];

function checkScratchDatabase(url: string): { host: string; database: string } {
  const parsed = new URL(url);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (!/(test|scratch)/i.test(database) && process.env['ALLOW_PG_TESTS'] !== '1') {
    throw new Error(
      `TEST_DATABASE_URL points at database "${database}", which does not look like a scratch database (name must match /(test|scratch)/i). Set ALLOW_PG_TESTS=1 to override.`,
    );
  }
  return { host: parsed.host, database };
}

// Throws at load time for a non-scratch name, so the suite never starts against it.
const pgTarget = TEST_DATABASE_URL ? checkScratchDatabase(TEST_DATABASE_URL) : null;

const sign = (sub: string): Promise<string> =>
  new SignJWT({ role: 'authenticated' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET));

/** Every /sync route, so the auth test cannot miss one. */
const SYNC_ROUTES: [string, string][] = [
  ['GET', '/sync/head'],
  ['GET', '/sync/pull'],
  ['POST', '/sync/push'],
  ['GET', '/sync/play-counts'],
  ['POST', '/sync/play-counts/record'],
  ['GET', '/sync/stack'],
  ['POST', '/sync/stack'],
  ['GET', '/sync/exclusions'],
  ['POST', '/sync/exclusions'],
  ['DELETE', '/sync/account-data'],
];

interface Harness {
  store: SyncStore;
  /** Removes both test accounts' rows. */
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** Opens a store, optionally with lowered quotas. */
type Open = (quotas?: Partial<SyncQuotas>) => Promise<Harness>;

const libraryRow = (trackId: string, title: string | null, updatedAt: string, extra = {}) => ({
  track_id: trackId,
  provider_id: 'youtube',
  title,
  artist: 'Artist',
  updated_at: updatedAt,
  ...extra,
});

const playlistRow = (id: string, updatedAt: string, trackIds: string[]) => ({
  id,
  name: 'Mix',
  created_at: T1,
  updated_at: updatedAt,
  track_ids: trackIds,
  added_at: [],
});

/**
 * Two server-clock writes must not share a stamp, or a cursor test cannot tell
 * them apart. Postgres stamps are microseconds, the cursor is milliseconds.
 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const enc = encodeURIComponent;

/**
 * The /sync contract, run against each store. Both stores must pass the same
 * tests: that is what keeps the in-memory store a fair stand-in in route tests.
 */
function syncTests(open: Open): void {
  let harness: Harness;
  let app: FastifyInstance;
  let tokenA: string;
  let tokenB: string;

  beforeAll(async () => {
    harness = await open();
    tokenA = await sign(USER_A);
    tokenB = await sign(USER_B);
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await harness.reset();
    app = await buildApp(loadConfig(BASE_ENV), { syncStore: harness.store });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const call = (method: string, url: string, token: string, payload?: object) =>
    app.inject({
      method: method as 'GET',
      url,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });

  it('refuses every /sync route without a bearer token, and the static token with 403', async () => {
    for (const [method, url] of SYNC_ROUTES) {
      const anonymous = await app.inject({ method: method as 'GET', url });
      expect(anonymous.statusCode, `${method} ${url}`).toBe(401);

      const staticToken = await call(method, url, TOKEN, method.startsWith('P') ? {} : undefined);
      expect(staticToken.statusCode, `${method} ${url} (static)`).toBe(403);
    }
  });

  it('keeps each account to its own rows', async () => {
    const pushed = await call('POST', '/sync/push', tokenA, {
      library: [libraryRow('track-1', 'A song', T1)],
    });
    expect(pushed.statusCode).toBe(200);

    const pullB = (await call('GET', '/sync/pull', tokenB)).json();
    expect(pullB.library).toEqual([]);
    expect((await call('GET', '/sync/head', tokenB)).json()).toEqual({ updatedAt: null });

    const pullA = (await call('GET', '/sync/pull', tokenA)).json();
    expect(pullA.library.map((r: { title: string }) => r.title)).toEqual(['A song']);

    // B's delete touches only B's rows.
    expect((await call('DELETE', '/sync/account-data', tokenB)).statusCode).toBe(204);
    expect((await call('GET', '/sync/pull', tokenA)).json().library).toHaveLength(1);
  });

  it('pulls by the server cursor: a write with an old client clock still comes back', async () => {
    await call('POST', '/sync/push', tokenA, {
      library: [libraryRow('track-1', 'Song', T2)],
      playlists: [playlistRow('p1', T1, ['track-1'])],
    });
    await tick();
    const first = (await call('GET', '/sync/pull', tokenA)).json();
    expect(first.library).toHaveLength(1);
    expect(first.playlistTracks).toHaveLength(1);
    expect(first.cursor).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(first.cursor))).toBe(false);

    // Nothing written since the cursor: nothing comes back.
    const idle = (await call('GET', `/sync/pull?since=${enc(first.cursor)}`, tokenA)).json();
    expect(idle).toMatchObject({ library: [], playlists: [], playlistTracks: [], importSessions: [] });

    // An offline device pushes a row dated long before the cursor. It is still pulled,
    // because the server stamped it after the cursor.
    await tick();
    await call('POST', '/sync/push', tokenA, {
      library: [libraryRow('late-track', 'Late', T1)],
    });
    const late = (await call('GET', `/sync/pull?since=${enc(first.cursor)}`, tokenA)).json();
    expect(late.library.map((r: { track_id: string }) => r.track_id)).toEqual(['late-track']);
    expect(late.library[0].updated_at).toBe(T1);
    expect(late.cursor).not.toBe(first.cursor);
  });

  it('pulls tombstones changed since the cursor, with no playlist tracks for a deleted playlist', async () => {
    await call('POST', '/sync/push', tokenA, {
      library: [libraryRow('track-1', 'Song', T1)],
      playlists: [playlistRow('p1', T1, ['track-1'])],
    });
    await tick();
    const first = (await call('GET', '/sync/pull', tokenA)).json();
    await tick();

    const tombstone = await call('POST', '/sync/push', tokenA, {
      library: [libraryRow('track-1', null, T1, { deleted_at: T1 })],
      playlists: [
        { id: 'p1', name: 'Mix', created_at: T1, updated_at: T2, deleted_at: T2, track_ids: [] },
      ],
    });
    expect(tombstone.json()).toEqual({ playlists: [{ id: 'p1', applied: true }] });

    const since = (await call('GET', `/sync/pull?since=${enc(first.cursor)}`, tokenA)).json();
    expect(since.library).toEqual([expect.objectContaining({ track_id: 'track-1', deleted_at: T1 })]);
    expect(since.playlists).toEqual([expect.objectContaining({ id: 'p1', deleted_at: T2 })]);
    expect(since.playlistTracks).toEqual([]);
  });

  it('head is the newest server stamp of library, playlists and sessions only', async () => {
    expect((await call('GET', '/sync/head', tokenA)).json()).toEqual({ updatedAt: null });

    await call('POST', '/sync/push', tokenA, { library: [libraryRow('track-1', 'Song', T1)] });
    const head = (await call('GET', '/sync/head', tokenA)).json().updatedAt as string;
    expect(Number.isNaN(Date.parse(head))).toBe(false);

    // Play counts and exclusions do not move the pull cursor.
    await tick();
    await call('POST', '/sync/play-counts/record', tokenA, {
      plays: [{ track_id: 'track-1', count: 1, track: { title: 'Song' } }],
    });
    await call('POST', '/sync/exclusions', tokenA, {
      exclusions: [{ track_id: 'track-2', at: Date.now() }],
    });
    expect((await call('GET', '/sync/head', tokenA)).json()).toEqual({ updatedAt: head });

    // A library write does move it.
    await tick();
    await call('POST', '/sync/push', tokenA, { library: [libraryRow('track-3', 'New', T1)] });
    const moved = (await call('GET', '/sync/head', tokenA)).json().updatedAt as string;
    expect(Date.parse(moved)).toBeGreaterThan(Date.parse(head));
  });

  it('applies last-write-wins by updated_at', async () => {
    await call('POST', '/sync/push', tokenA, { library: [libraryRow('track-1', 'new', T2)] });
    await call('POST', '/sync/push', tokenA, { library: [libraryRow('track-1', 'old', T1)] });
    const library = (await call('GET', '/sync/pull', tokenA)).json().library;
    expect(library.map((r: { title: string }) => r.title)).toEqual(['new']);

    const first = (
      await call('POST', '/sync/push', tokenA, {
        playlists: [playlistRow('p1', T1, ['a', 'b'])],
      })
    ).json();
    expect(first.playlists).toEqual([{ id: 'p1', applied: true }]);

    // A playlist applies only when strictly newer: an equal clock is ignored.
    const equal = (
      await call('POST', '/sync/push', tokenA, { playlists: [playlistRow('p1', T1, ['c'])] })
    ).json();
    expect(equal.playlists).toEqual([{ id: 'p1', applied: false }]);

    const newer = (
      await call('POST', '/sync/push', tokenA, { playlists: [playlistRow('p1', T2, ['c'])] })
    ).json();
    expect(newer.playlists).toEqual([{ id: 'p1', applied: true }]);
    const pulled = (await call('GET', '/sync/pull', tokenA)).json();
    expect(
      pulled.playlistTracks.map((t: { track_id: string }) => t.track_id),
    ).toEqual(['c']);
  });

  it('rejects a malformed row without writing any of the batch', async () => {
    const bad = await call('POST', '/sync/push', tokenA, {
      library: [
        libraryRow('track-ok', 'Fine', T1),
        libraryRow('track-bad', 'No provider', T1, { provider_id: null }),
      ],
    });
    expect(bad.statusCode).toBe(400);
    expect((await call('GET', '/sync/pull', tokenA)).json().library).toEqual([]);
  });

  it('adds play counts across records', async () => {
    const play = (count: number) => ({
      track_id: 'track-1',
      count,
      at: Date.parse(T2),
      first: Date.parse(T1),
      track: { providerId: 'youtube', title: 'Song', artist: 'Artist' },
    });
    await call('POST', '/sync/play-counts/record', tokenA, { plays: [play(2)] });
    const again = (
      await call('POST', '/sync/play-counts/record', tokenA, { plays: [play(3)] })
    ).json();
    expect(again.totals).toEqual([expect.objectContaining({ track_id: 'track-1', count: 5 })]);
    const counts = (await call('GET', '/sync/play-counts', tokenA)).json();
    expect(counts.playCounts).toEqual([expect.objectContaining({ track_id: 'track-1', count: 5 })]);
  });

  it('orders the stack by moves and reports a non-object track as rejected', async () => {
    const pushed = await call('POST', '/sync/stack', tokenA, {
      upsert: [
        { entry_id: 'e1', position: 0, track: { title: 'One' } },
        { entry_id: 'e2', position: 1, track: { title: 'Two' } },
        { entry_id: 'bad', position: 2, track: 'not-an-object' },
      ],
    });
    expect(pushed.json()).toEqual({ rejected: ['bad'] });

    await call('POST', '/sync/stack', tokenA, {
      move: [
        { entry_id: 'e2', position: 0 },
        { entry_id: 'e1', position: 1 },
      ],
    });
    const stack = (await call('GET', '/sync/stack', tokenA)).json().stack;
    expect(stack.map((e: { entry_id: string }) => e.entry_id)).toEqual(['e2', 'e1']);
  });

  it('keeps exclusions inside the 12-hour window', async () => {
    const now = Date.now();
    await call('POST', '/sync/exclusions', tokenA, {
      exclusions: [
        { track_id: 'recent', at: now - 60_000 },
        { track_id: 'stale', at: now - 13 * 3600_000 },
      ],
    });
    const listed = (await call('GET', '/sync/exclusions', tokenA)).json();
    expect(listed.exclusions.map((e: { track_id: string }) => e.track_id)).toEqual(['recent']);
    expect(listed.cursor).toEqual(expect.any(String));
  });

  it('pulls exclusions by cursor', async () => {
    const now = Date.now();
    await call('POST', '/sync/exclusions', tokenA, {
      exclusions: [{ track_id: 'a', at: now - 2000 }],
    });
    await tick();
    const first = (await call('GET', '/sync/exclusions', tokenA)).json();
    await tick();
    await call('POST', '/sync/exclusions', tokenA, {
      exclusions: [{ track_id: 'b', at: now - 1000 }],
    });
    const since = (await call('GET', `/sync/exclusions?since=${enc(first.cursor)}`, tokenA)).json();
    expect(since.exclusions.map((e: { track_id: string }) => e.track_id)).toEqual(['b']);
  });
}

/**
 * Account quotas refuse a push with 422 before anything of that call is written.
 * Lowered quotas keep the tests quick; the defaults are in SYNC_QUOTAS.
 */
function quotaTests(open: Open): void {
  const QUOTAS: Partial<SyncQuotas> = {
    libraryRows: 2,
    playlists: 2,
    playlistTracks: 3,
    importSessions: 1,
    importSessionTracks: 2,
    playCounts: 2,
  };
  let harness: Harness;
  let app: FastifyInstance;
  let tokenA: string;

  beforeAll(async () => {
    harness = await open(QUOTAS);
    tokenA = await sign(USER_A);
  });

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await harness.reset();
    app = await buildApp(loadConfig(BASE_ENV), { syncStore: harness.store });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const call = (method: string, url: string, payload?: object) =>
    app.inject({
      method: method as 'GET',
      url,
      headers: { authorization: `Bearer ${tokenA}` },
      payload,
    });

  it('refuses library rows past the quota with 422, and an update of a stored row still applies', async () => {
    expect(
      (await call('POST', '/sync/push', { library: [libraryRow('a', 'A', T1), libraryRow('b', 'B', T1)] }))
        .statusCode,
    ).toBe(200);

    const refused = await call('POST', '/sync/push', {
      library: [libraryRow('c', 'C', T1)],
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toEqual({ error: 'quota-exceeded', quota: 'libraryRows', limit: 2 });

    const updated = await call('POST', '/sync/push', {
      library: [libraryRow('a', 'A2', T2)],
    });
    expect(updated.statusCode).toBe(200);
    const pulled = (await call('GET', '/sync/pull')).json();
    expect(pulled.library.map((r: { track_id: string }) => r.track_id).sort()).toEqual(['a', 'b']);
    expect(pulled.library.find((r: { track_id: string }) => r.track_id === 'a').title).toBe('A2');
  });

  it('refuses a playlist past the playlist quota and writes none of that call', async () => {
    await call('POST', '/sync/push', { playlists: [playlistRow('p1', T1, ['a'])] });
    const refused = await call('POST', '/sync/push', {
      playlists: [playlistRow('p1', T2, ['b']), playlistRow('p2', T1, []), playlistRow('p3', T1, [])],
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toEqual({ error: 'quota-exceeded', quota: 'playlists', limit: 2 });

    // All or nothing: p1 keeps its old version, p2 and p3 do not exist.
    const pulled = (await call('GET', '/sync/pull')).json();
    expect(pulled.playlists.map((p: { id: string }) => p.id)).toEqual(['p1']);
    expect(pulled.playlistTracks.map((t: { track_id: string }) => t.track_id)).toEqual(['a']);
  });

  it('refuses playlist tracks past the track quota', async () => {
    await call('POST', '/sync/push', { playlists: [playlistRow('p1', T1, ['a', 'b'])] });
    const refused = await call('POST', '/sync/push', {
      playlists: [playlistRow('p2', T1, ['c', 'd'])],
    });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toEqual({ error: 'quota-exceeded', quota: 'playlistTracks', limit: 3 });
    const pulled = (await call('GET', '/sync/pull')).json();
    expect(pulled.playlists.map((p: { id: string }) => p.id)).toEqual(['p1']);
  });

  it('refuses a second import session and session track ids past the quotas', async () => {
    const session = (id: string, trackIds: string[]) => ({
      id,
      kind: 'files',
      label: id,
      created_at: T1,
      updated_at: T1,
      track_ids: trackIds,
    });
    expect(
      (await call('POST', '/sync/push', { importSessions: [session('s1', ['a'])] })).statusCode,
    ).toBe(200);
    const sessionCap = await call('POST', '/sync/push', { importSessions: [session('s2', [])] });
    expect(sessionCap.json()).toEqual({
      error: 'quota-exceeded',
      quota: 'importSessions',
      limit: 1,
    });

    const idCap = await call('POST', '/sync/push', {
      importSessions: [session('s1', ['a', 'b', 'c'])],
    });
    expect(idCap.json()).toEqual({
      error: 'quota-exceeded',
      quota: 'importSessionTracks',
      limit: 2,
    });
  });

  it('refuses a play for a new track past the play-count quota, while stored tracks keep counting', async () => {
    const plays = (ids: string[]) => ids.map((track_id) => ({ track_id, count: 1 }));
    expect(
      (await call('POST', '/sync/play-counts/record', { plays: plays(['a', 'b']) })).statusCode,
    ).toBe(200);

    const refused = await call('POST', '/sync/play-counts/record', { plays: plays(['c']) });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toEqual({ error: 'quota-exceeded', quota: 'playCounts', limit: 2 });

    // A stored track is not a new row: it still counts up at the cap.
    expect(
      (await call('POST', '/sync/play-counts/record', { plays: plays(['a']) })).statusCode,
    ).toBe(200);
    const { playCounts } = (await call('GET', '/sync/play-counts')).json();
    expect(playCounts.map((r: { track_id: string }) => r.track_id)).toEqual(['a', 'b']);
    expect(playCounts.find((r: { track_id: string }) => r.track_id === 'a').count).toBe(2);
  });
}

/** Route guards that run before the store: the per-user budget and the body limit. */
function requestGuardTests(): void {
  it('answers 429 with Retry-After once the per-user /sync budget is spent, before the body is parsed', async () => {
    const app = await buildApp(loadConfig({ ...BASE_ENV, SYNC_RATE_LIMIT_MAX: '2' }), {
      syncStore: new MemorySyncStore(),
    });
    try {
      const token = await sign(USER_A);
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      expect((await app.inject({ method: 'GET', url: '/sync/head', headers })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/sync/head', headers })).statusCode).toBe(200);

      const throttled = await app.inject({ method: 'GET', url: '/sync/head', headers });
      expect(throttled.statusCode).toBe(429);
      expect(throttled.json()).toEqual({ error: 'too-many-requests' });
      expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // A malformed body on a throttled route is a 429, not a 400: no parse happens first.
      const malformed = await app.inject({
        method: 'POST',
        url: '/sync/push',
        headers,
        payload: '{"library":',
      });
      expect(malformed.statusCode).toBe(429);

      // The budget is per account: user B is not throttled by A's spend.
      const other = await sign(USER_B);
      const fresh = await app.inject({
        method: 'GET',
        url: '/sync/head',
        headers: { authorization: `Bearer ${other}` },
      });
      expect(fresh.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('applies SYNC_RATE_LIMIT_MAX on its own, above the global RATE_LIMIT_MAX', async () => {
    const app = await buildApp(
      loadConfig({ ...BASE_ENV, RATE_LIMIT_MAX: '2', SYNC_RATE_LIMIT_MAX: '5' }),
      { syncStore: new MemorySyncStore() },
    );
    try {
      const headers = { authorization: `Bearer ${await sign(USER_A)}` };
      for (let i = 0; i < 5; i += 1) {
        expect((await app.inject({ method: 'GET', url: '/sync/head', headers })).statusCode).toBe(
          200,
        );
      }
      expect((await app.inject({ method: 'GET', url: '/sync/head', headers })).statusCode).toBe(
        429,
      );
    } finally {
      await app.close();
    }
  });

  it('accepts a full 500-entry stack (tracks at the 8 KiB cap) under its body limit', async () => {
    const app = await buildApp(loadConfig(BASE_ENV), { syncStore: new MemorySyncStore() });
    try {
      const upsert = Array.from({ length: SYNC_LIMITS.stackCap }, (_, i) => ({
        entry_id: `e${i}`,
        position: i,
        track: { title: 'x'.repeat(7900) },
      }));
      const res = await app.inject({
        method: 'POST',
        url: '/sync/stack',
        headers: {
          authorization: `Bearer ${await sign(USER_A)}`,
          'content-type': 'application/json',
        },
        payload: { upsert },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ rejected: [] });
    } finally {
      await app.close();
    }
  });

  it('answers 413 for a stack body over its limit', async () => {
    const app = await buildApp(loadConfig(BASE_ENV), { syncStore: new MemorySyncStore() });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/sync/stack',
        headers: {
          authorization: `Bearer ${await sign(USER_A)}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ upsert: [], pad: 'x'.repeat(SYNC_LIMITS.stackBodyBytes) }),
      });
      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({ error: 'payload-too-large' });
    } finally {
      await app.close();
    }
  });

  it('answers 413 for a push body over 8 MiB', async () => {
    const app = await buildApp(loadConfig(BASE_ENV), { syncStore: new MemorySyncStore() });
    try {
      const token = await sign(USER_A);
      const payload = JSON.stringify({ library: [], pad: 'x'.repeat(SYNC_LIMITS.pushBodyBytes) });
      const res = await app.inject({
        method: 'POST',
        url: '/sync/push',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        payload,
      });
      expect(res.statusCode).toBe(413);
      expect(res.json()).toEqual({ error: 'payload-too-large' });
    } finally {
      await app.close();
    }
  });
}

describe('sync routes (memory store)', () => {
  syncTests(async (quotas) => {
    const store = new MemorySyncStore(quotas);
    const reset = async () => {
      await store.deleteAccountData(USER_A);
      await store.deleteAccountData(USER_B);
    };
    return { store, reset, close: () => store.close() };
  });

  quotaTests(async (quotas) => {
    const store = new MemorySyncStore(quotas);
    return {
      store,
      reset: () => store.deleteAccountData(USER_A),
      close: () => store.close(),
    };
  });

  requestGuardTests();

  it('reports sync: supabase and registers no /sync routes without DATABASE_URL', async () => {
    const app = await buildApp(loadConfig(BASE_ENV), { syncStore: null });
    try {
      expect((await app.inject({ method: 'GET', url: '/app-config' })).json()).toMatchObject({
        sync: 'supabase',
      });
      const token = await sign(USER_A);
      const res = await app.inject({
        method: 'GET',
        url: '/sync/head',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('reports sync: server when DATABASE_URL is set', async () => {
    const app = await buildApp(
      loadConfig({ ...BASE_ENV, DATABASE_URL: 'postgres://user:secret@127.0.0.1:1/db' }),
      { syncStore: new MemorySyncStore() },
    );
    try {
      expect((await app.inject({ method: 'GET', url: '/app-config' })).json()).toMatchObject({
        sync: 'server',
      });
    } finally {
      await app.close();
    }
  });
});

/**
 * Needs TEST_DATABASE_URL pointing at a SCRATCH database: the store runs its
 * migrations there, and the tests delete the rows of the fixed test user ids.
 * Run with `npm run test:server:pg`.
 */
describe.skipIf(!pgTarget)('sync routes (postgres store)', () => {
  beforeAll(() => {
    if (pgTarget) process.stdout.write(`[test:server:pg] ${pgTarget.host}/${pgTarget.database}\n`);
  });

  syncTests(async (quotas) => {
    const store = await createPgSyncStore(TEST_DATABASE_URL as string, quotas);
    const reset = async () => {
      await store.deleteAccountData(USER_A);
      await store.deleteAccountData(USER_B);
    };
    return { store, reset, close: () => store.close() };
  });

  quotaTests(async (quotas) => {
    const store = await createPgSyncStore(TEST_DATABASE_URL as string, quotas);
    return {
      store,
      reset: () => store.deleteAccountData(USER_A),
      close: () => store.close(),
    };
  });

  describe('postgres guarantees', () => {
    let store: PgSyncStore;
    let raw: Sql;

    beforeAll(async () => {
      store = await createPgSyncStore(TEST_DATABASE_URL as string);
      raw = postgres(TEST_DATABASE_URL as string, { max: 1, onnotice: () => undefined });
    });

    afterAll(async () => {
      await raw.end({ timeout: 5 });
      await store.close();
    });

    beforeEach(async () => {
      await store.deleteAccountData(USER_A);
    });

    const playlist = (id: string, updatedAt: string, trackIds: string[]): PlaylistPush => ({
      id,
      name: 'Mix',
      visibility: 'private',
      auto_download: false,
      created_at: T1,
      updated_at: updatedAt,
      deleted_at: null,
      track_ids: trackIds,
      added_at: trackIds.map(() => null),
    });

    it('records the 0002 cursor migration', async () => {
      const rows = await raw<{ id: string }[]>`select id from schema_migrations`;
      expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining(['0002_sync_cursor']));
    });

    it('stamps synced_at from the server on each applied write and keeps updated_at as the client clock', async () => {
      await store.pushLibrary(USER_A, [parseRow('x', 'v1', T2)]);
      const [first] = await raw<{ synced_at: Date; updated_at: string }[]>`
        select synced_at, updated_at from library_items where user_id = ${USER_A} and track_id = 'x'`;
      expect(new Date(first!.synced_at).getTime()).toBeGreaterThan(Date.parse('2026-06-01T00:00:00Z'));
      expect(new Date(first!.updated_at).toISOString()).toBe(T2);

      // A losing write (older client clock) changes nothing, not even synced_at.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.pushLibrary(USER_A, [parseRow('x', 'old', T1)]);
      const [kept] = await raw<{ synced_at: Date; title: string }[]>`
        select synced_at, title from library_items where user_id = ${USER_A} and track_id = 'x'`;
      expect(kept!.title).toBe('v1');
      expect(new Date(kept!.synced_at).getTime()).toBe(new Date(first!.synced_at).getTime());

      // A winning write moves the stamp forward.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await store.pushLibrary(USER_A, [parseRow('x', 'v2', T2)]);
      const [moved] = await raw<{ synced_at: Date; title: string }[]>`
        select synced_at, title from library_items where user_id = ${USER_A} and track_id = 'x'`;
      expect(moved!.title).toBe('v2');
      expect(new Date(moved!.synced_at).getTime()).toBeGreaterThan(new Date(first!.synced_at).getTime());
    });

    it('serialises concurrent first writes of one playlist: both calls finish and the newer version wins', async () => {
      for (let i = 0; i < 5; i += 1) {
        const id = `race-${i}`;
        const older = playlist(id, T1, ['a']);
        const newer = playlist(id, T2, ['b', 'c']);
        const [first, second] = await Promise.all([
          store.pushPlaylists(USER_A, [older]),
          store.pushPlaylists(USER_A, [newer]),
        ]);
        // Exactly one of the two applies, whichever ran first.
        expect([...first, ...second].filter((r) => r.applied)).toHaveLength(
          first[0]!.applied && second[0]!.applied ? 2 : 1,
        );
      }
      const pulled = await store.pull(USER_A, null);
      for (let i = 0; i < 5; i += 1) {
        const row = pulled.playlists.find((p) => p.id === `race-${i}`);
        expect(row?.updated_at).toBe(T2);
        const tracks = pulled.playlistTracks
          .filter((t) => t.playlist_id === `race-${i}`)
          .map((t) => t.track_id);
        expect(tracks).toEqual(['b', 'c']);
      }
    });

    it('pull returns a cursor from the server clock and filters on synced_at', async () => {
      await store.pushLibrary(USER_A, [parseRow('x', 'v1', T1)]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const first = await store.pull(USER_A, null);
      expect(Date.parse(first.cursor)).toBeGreaterThan(Date.parse('2026-06-01T00:00:00Z'));
      const later = await store.pull(USER_A, first.cursor);
      expect(later.library).toEqual([]);
    });
  });
});

/** A library row as the store takes it (the route parses JSON into this shape). */
function parseRow(trackId: string, title: string, updatedAt: string) {
  return {
    track_id: trackId,
    provider_id: 'youtube',
    title,
    artist: 'Artist',
    album: null,
    year: null,
    genre: null,
    duration_sec: null,
    art_url: null,
    isrc: null,
    spotify_id: null,
    source_site: null,
    source_url: null,
    source_id: null,
    saved: false,
    saved_at: null,
    updated_at: updatedAt,
    deleted_at: null,
  };
}
