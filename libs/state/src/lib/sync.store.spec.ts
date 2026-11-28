import { TestBed } from '@angular/core/testing';
import { MusicSourceRegistry } from '@open-record/music-source';
import { SETTINGS_KEYS, StoragePort, createInMemoryStorage } from '@open-record/storage';
import { AuthStore } from './auth.store';
import { ImportSessionsStore } from './import-sessions.store';
import {
  AuthPort,
  SyncPort,
  type SyncCursorBasis,
  type SyncImportSession,
  type SyncSnapshot,
} from './ports';
import { SyncStore } from './sync.store';

const HOUR = 3_600_000;
const OVERLAP = 60_000;
/** SyncStore's background poll interval. */
const POLL = 5 * 60_000;

/**
 * A fake cloud copy. Each row carries a server change stamp (`synced_at`) that
 * `put` sets; `pull` serves rows stamped at or after `since`; `head` is the
 * newest stamp. `updatedAt` on a row is the client's clock, which the stamp
 * does not follow.
 *
 * `basis` is the cursor semantics of the port under test, as the real ports
 * report them: `clock` (the server: a clock reading taken before the rows) or
 * `stamp` (Supabase: the newest stamp read, no clock reading).
 */
function fakeCloud(
  seed: SyncImportSession[] = [],
  basis: SyncCursorBasis = 'clock',
  /** False: the port reports no cursor (the Supabase `updated_at` fallback). */
  reportsCursor = true,
) {
  const sessions = new Map<string, SyncImportSession>();
  const stamps = new Map<string, number>();
  const state = { backend: 'supabase' };
  const put = (s: SyncImportSession, stamp = Date.now()) => {
    sessions.set(s.id, { ...s });
    stamps.set(s.id, stamp);
  };
  for (const s of seed) put(s, 0);
  const newestIso = (): string | null => {
    const newest = Math.max(-Infinity, ...stamps.values());
    return Number.isFinite(newest) ? new Date(newest).toISOString() : null;
  };
  const port = {
    userId: async () => 'u1',
    backend: vi.fn(async () => state.backend),
    cursorBasis: vi.fn(async () => basis),
    head: vi.fn(async () => newestIso()),
    pull: vi.fn(async (options?: { since?: string }): Promise<SyncSnapshot> => {
      const from = options?.since ? Date.parse(options.since) : -Infinity;
      // Read the cursor first, as the real ports do: rows written during the pull
      // are then newer than it.
      const cursor =
        basis === 'stamp' ? (newestIso() ?? '1970-01-01T00:00:00.000Z') : new Date().toISOString();
      return {
        library: [],
        playlists: [],
        importSessions: [...sessions.values()]
          .filter((s) => (stamps.get(s.id) ?? 0) >= from)
          .map((s) => ({ ...s })),
        ...(reportsCursor ? { cursor } : {}),
      };
    }),
    push: vi.fn(async (changes: SyncSnapshot) => {
      for (const s of changes.importSessions) put(s);
    }),
  };
  return { port, sessions, put, state };
}

/** An import-history session as the cloud holds it. */
function session(id: string, updatedAt: number): SyncImportSession {
  return {
    id,
    kind: 'files',
    label: `Audio files · ${id}`,
    createdAt: 1,
    added: 1,
    skipped: 0,
    failed: 0,
    trackIds: ['a'],
    updatedAt,
  };
}

function setup(port: ReturnType<typeof fakeCloud>['port']) {
  const auth = {
    activeProject: async () => ({ url: 'https://x.supabase.co', anonKey: 'anon' }),
    restore: async () => ({ id: 'u1', email: 'me@example.com' }),
    onChange: () => () => undefined,
    onRecovery: () => () => undefined,
  } as unknown as AuthPort;
  const storage = createInMemoryStorage();
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      { provide: StoragePort, useValue: storage },
      { provide: MusicSourceRegistry, useValue: new MusicSourceRegistry() },
      { provide: AuthPort, useValue: auth },
      { provide: SyncPort, useValue: port as unknown as SyncPort },
    ],
  });
  return TestBed.inject(AuthStore)
    .start()
    .then(() => ({
      sessions: TestBed.inject(ImportSessionsStore),
      sync: TestBed.inject(SyncStore),
      storage,
    }));
}

/** The stored ledger's fields the tests check. */
async function ledgerOf(storage: ReturnType<typeof createInMemoryStorage>) {
  return (await storage.settings.get(SETTINGS_KEYS.syncState)) as {
    backend?: string;
    remoteCursor?: string;
  };
}

describe('account sync partial pulls', () => {
  afterEach(() => vi.useRealTimers());

  it('a partial pull keeps rows it does not return; a local delete still reaches the cloud', async () => {
    const { port, sessions: cloud, put } = fakeCloud();
    const { sessions, sync } = await setup(port);
    const mine = await sessions.record({
      kind: 'files',
      added: 1,
      skipped: 0,
      failed: 0,
      trackIds: ['a'],
    });
    await sync.syncNow(); // first sync: a full pull, uploads `mine`

    // Unchanged in the cloud since before the cursor: the next pull omits it.
    put({ ...session(mine.id, Date.now() - HOUR) }, Date.now() - HOUR);
    port.pull.mockClear();
    port.push.mockClear();
    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith({ since: expect.any(String) });
    // Unchanged here and absent from the partial pull: nothing to upload.
    expect(port.push).not.toHaveBeenCalled();
    expect(sessions.sessions().map((s) => s.id)).toEqual([mine.id]);
    expect(cloud.get(mine.id)?.deletedAt).toBeUndefined();

    // Deleting it here must still reach the cloud, though the pull omitted it.
    await sessions.deleteKind('files');
    await sync.syncNow();
    expect(cloud.get(mine.id)?.deletedAt).toBeTruthy();
  });

  it('pulls a row stamped after the cursor even when its updatedAt is old', async () => {
    // Regression: an offline device pushed an edit dated in the past. The
    // cloud stamped it when it arrived, so the next incremental pull gets it.
    const { port, put } = fakeCloud();
    const { sessions, sync } = await setup(port);
    await sync.syncNow(); // first sync sets the cursor

    put(session('old-edit', Date.now() - 2 * HOUR), Date.now());
    port.pull.mockClear();
    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith({ since: expect.any(String) });
    expect(sessions.sessions().map((s) => s.id)).toEqual(['old-edit']);
  });

  it('applies a tombstone that arrives in an incremental pull', async () => {
    const { port, put } = fakeCloud([session('other', 5)]);
    const { sessions, sync } = await setup(port);
    await sync.syncNow(); // first sync brings `other` in
    expect(sessions.sessions().map((s) => s.id)).toEqual(['other']);

    // Another device deletes it: a tombstone stamped after the last sync.
    put({ ...session('other', 5), updatedAt: Date.now(), deletedAt: Date.now() }, Date.now());
    port.pull.mockClear();
    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith({ since: expect.any(String) });
    expect(sessions.sessions()).toEqual([]);
  });

  it('persists the pull cursor and starts the next incremental pull 60 s before it', async () => {
    const { port } = fakeCloud([session('other', 5)]);
    const { sync, storage } = await setup(port);
    await sync.syncNow(); // first sync: full, reports a cursor

    const cursor = (await port.pull.mock.results[0].value).cursor as string;
    expect((await ledgerOf(storage)).remoteCursor).toBe(cursor);

    port.pull.mockClear();
    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith({
      since: new Date(Date.parse(cursor) - OVERLAP).toISOString(),
    });
  });

  it('a change of cloud copy starts over with a full pull', async () => {
    const { port, state, sessions: cloud } = fakeCloud([session('other', 5)]);
    state.backend = 'server:https://srv.example';
    const { sessions, sync, storage } = await setup(port);
    await sync.syncNow();
    expect((await ledgerOf(storage)).backend).toBe('server:https://srv.example');

    port.pull.mockClear();
    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith({ since: expect.any(String) });

    // Same account, other copy: nothing from the old copy is trusted.
    state.backend = 'supabase';
    port.pull.mockClear();
    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith(undefined);
    expect((await ledgerOf(storage)).backend).toBe('supabase');
    expect(sessions.sessions().map((s) => s.id)).toEqual(['other']);
    expect(cloud.has('other')).toBe(true);
  });

  it('"Sync now" from the account page is a full pull, even with a fresh cursor', async () => {
    const { port } = fakeCloud([session('other', 5)]);
    const { sync } = await setup(port);
    await sync.syncNow(); // first sync: full, sets the cursor
    port.pull.mockClear();

    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith({ since: expect.any(String) });

    port.pull.mockClear();
    await sync.syncFull();
    expect(port.pull).toHaveBeenCalledWith(undefined);
  });

  it('a port with no cursor (unmigrated Supabase) runs a full pull on every pass', async () => {
    // Its stamps are client clocks, so an incremental pull could miss a late edit.
    const { port } = fakeCloud([session('other', 5)], 'stamp', false);
    const { sync, storage } = await setup(port);
    await sync.syncNow();
    expect((await ledgerOf(storage)).remoteCursor).toBeUndefined();

    port.pull.mockClear();
    await sync.syncNow();
    expect(port.pull).toHaveBeenCalledWith(undefined);
  });

  it.each<[SyncCursorBasis]>([['clock'], ['stamp']])(
    'a background poll skips while the cloud has nothing newer (%s cursor)',
    async (basis) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const { port, put } = fakeCloud([], basis);
      put(session('old', 5), Date.now() - HOUR);
      const { sync } = await setup(port);
      await runPollTest(port, put, sync);
    },
  );
});

/** The poll contract: idle polls skip, a newer cloud row makes the next poll pull. */
async function runPollTest(
  port: ReturnType<typeof fakeCloud>['port'],
  put: ReturnType<typeof fakeCloud>['put'],
  sync: SyncStore,
) {
  // Signed in before start: the sign-in effect runs now and its full pass is
  // the only pull before the poll.
  TestBed.flushEffects();
  sync.start();
  await vi.waitFor(() => expect(port.pull).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(sync.status()).toBe('idle'));
  port.pull.mockClear();
  port.head.mockClear();

  // Nothing in the cloud is newer than what was read: an idle poll must skip.
  await vi.advanceTimersByTimeAsync(POLL);
  await vi.waitFor(() => expect(port.head).toHaveBeenCalled());
  await vi.waitFor(() => expect(sync.status()).toBe('idle'));
  expect(port.pull).not.toHaveBeenCalled();

  // A row stamped after the cursor makes the next poll pull.
  put(session('new', Date.now()), Date.now());
  await vi.advanceTimersByTimeAsync(POLL);
  await vi.waitFor(() => expect(port.pull).toHaveBeenCalledWith({ since: expect.any(String) }));
}
