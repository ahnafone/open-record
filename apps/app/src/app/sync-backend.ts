import { Preferences } from '@capacitor/preferences';
import { createDefaultTransport, type HttpTransport } from '@open-record/providers/remote';
import {
  ExclusionSyncPort,
  PlayCountsPort,
  StackSyncPort,
  SUPABASE_SYNC_BACKEND,
  SyncPort,
  type SyncCursorBasis,
  type SyncExclusion,
  type SyncPlayCount,
  type SyncPlayIncrement,
  type SyncSnapshot,
  type SyncStackEntry,
  type SyncStackMove,
  type SyncStackPushResult,
} from '@open-record/state';

/**
 * Picks where account sync goes, per call. The download server's
 * `GET /app-config` reports `sync: 'server'` when it keeps the sync data
 * (`/sync/*`); anything else means Supabase (self-hosters, or an old server).
 */

export type SyncBackend = 'server' | 'supabase';

/** Preferences key for the last mode read per server (offline starts). */
export const SYNC_BACKEND_KEY = 'openRecord.sync.backend';

const CONFIG_TIMEOUT_MS = 10_000;

interface Remembered {
  server: string;
  sync: SyncBackend;
}

function normalise(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

async function remember(entry: Remembered): Promise<void> {
  try {
    await Preferences.set({ key: SYNC_BACKEND_KEY, value: JSON.stringify(entry) });
  } catch {
    // Storage is best-effort: the mode is simply re-read next start.
  }
}

async function recall(url: string): Promise<SyncBackend | null> {
  try {
    const { value } = await Preferences.get({ key: SYNC_BACKEND_KEY });
    if (!value) return null;
    const parsed = JSON.parse(value) as Partial<Remembered>;
    if (parsed.server !== url) return null;
    return parsed.sync === 'server' || parsed.sync === 'supabase' ? parsed.sync : null;
  } catch {
    return null;
  }
}

/** Which cloud copy a call goes to: the mode, and the ledger id it stands for. */
export interface SyncChoice {
  mode: SyncBackend;
  /** `supabase`, or `server:<normalised url>` (the ledger's backend id). */
  id: string;
}

/** Shown while the sync backend cannot be picked (server set, mode unknown). */
const UNAVAILABLE =
  'The download server did not answer, so sync cannot tell where to go yet. It will retry.';

/**
 * Resolves the sync backend for the saved server. A successful read is cached
 * per URL for the session and remembered on the device. A failed read (not
 * cached) falls back to the remembered mode for that URL.
 *
 * With no server URL the backend is Supabase. With a server URL but no read
 * and nothing remembered, `resolve` rejects: sync is paused for that call
 * rather than writing to a copy that may be the wrong one.
 */
export class SyncBackendResolver {
  private readonly known = new Map<string, SyncBackend>();
  private readonly reads = new Map<string, Promise<SyncBackend | null>>();

  constructor(
    private readonly serverUrl: () => Promise<string>,
    private readonly transport: HttpTransport = createDefaultTransport(),
  ) {}

  async resolve(): Promise<SyncChoice> {
    const url = normalise(await this.serverUrl().catch(() => ''));
    if (!url) return { mode: 'supabase', id: SUPABASE_SYNC_BACKEND };
    const mode = await this.mode(url);
    if (!mode) throw new Error(UNAVAILABLE);
    return { mode, id: mode === 'server' ? `server:${url}` : SUPABASE_SYNC_BACKEND };
  }

  private async mode(url: string): Promise<SyncBackend | null> {
    const known = this.known.get(url);
    if (known) return known;
    let pending = this.reads.get(url);
    if (!pending) {
      pending = this.read(url).finally(() => this.reads.delete(url));
      this.reads.set(url, pending);
    }
    return pending;
  }

  private async read(url: string): Promise<SyncBackend | null> {
    let sync: SyncBackend | null = null;
    try {
      const res = await this.transport.request({
        method: 'GET',
        url: `${url}/app-config`,
        headers: { accept: 'application/json' },
        timeoutMs: CONFIG_TIMEOUT_MS,
      });
      if (res.status >= 200 && res.status < 300) {
        const data = res.data as { sync?: unknown } | null;
        sync = data?.sync === 'server' ? 'server' : 'supabase';
      }
    } catch {
      // Unreachable or offline: use the remembered mode below.
    }
    if (sync) {
      this.known.set(url, sync);
      await remember({ server: url, sync });
      return sync;
    }
    return recall(url);
  }
}

/** Picks one of two ports for the resolved backend. */
function pick<T>(backend: SyncBackendResolver, server: T, cloud: T): Promise<T> {
  return backend.resolve().then((choice) => (choice.mode === 'server' ? server : cloud));
}

/** Library and playlists: the server's `/sync/*` or Supabase, per call. */
export class BackendSyncPort extends SyncPort {
  constructor(
    private readonly resolver: SyncBackendResolver,
    private readonly server: SyncPort,
    private readonly cloud: SyncPort,
  ) {
    super();
  }

  userId(): Promise<string | null> {
    return pick(this.resolver, this.server, this.cloud).then((p) => p.userId());
  }

  /**
   * The ledger id of the copy this call goes to; rejects when it is unknown.
   * The Supabase port may refine its id (its change-stamp column), so it is asked.
   */
  override async backend(): Promise<string> {
    const choice = await this.resolver.resolve();
    if (choice.mode === 'server') return choice.id;
    return (await this.cloud.backend?.()) ?? choice.id;
  }

  override cursorBasis(): Promise<SyncCursorBasis> {
    return pick(this.resolver, this.server, this.cloud).then(
      (p) => p.cursorBasis?.() ?? 'clock',
    );
  }

  pull(options?: { since?: string }): Promise<SyncSnapshot> {
    return pick(this.resolver, this.server, this.cloud).then((p) => p.pull(options));
  }

  // Both backends implement `head`, so the store always gets a probe.
  head(): Promise<string | null> {
    return pick(this.resolver, this.server, this.cloud).then((p) => p.head?.() ?? null);
  }

  push(changes: SyncSnapshot): Promise<void> {
    return pick(this.resolver, this.server, this.cloud).then((p) => p.push(changes));
  }
}

/** Your Stack: the server's `/sync/stack` or Supabase, per call. */
export class BackendStackSync extends StackSyncPort {
  constructor(
    private readonly backend: SyncBackendResolver,
    private readonly server: StackSyncPort,
    private readonly cloud: StackSyncPort,
  ) {
    super();
  }

  userId(): Promise<string | null> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.userId());
  }

  pull(): Promise<SyncStackEntry[]> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.pull());
  }

  push(changes: {
    upsert: SyncStackEntry[];
    move: SyncStackMove[];
    remove: string[];
  }): Promise<SyncStackPushResult> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.push(changes));
  }
}

/** Recent exclusions: the server's `/sync/exclusions` or Supabase, per call. */
export class BackendExclusionSync extends ExclusionSyncPort {
  constructor(
    private readonly backend: SyncBackendResolver,
    private readonly server: ExclusionSyncPort,
    private readonly cloud: ExclusionSyncPort,
  ) {
    super();
  }

  pull(): Promise<Record<string, number>> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.pull());
  }

  push(items: Array<SyncExclusion>): Promise<void> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.push(items));
  }
}

/** Play counts: the server's `/sync/play-counts` or Supabase, per call. */
export class BackendPlayCounts extends PlayCountsPort {
  constructor(
    private readonly backend: SyncBackendResolver,
    private readonly server: PlayCountsPort,
    private readonly cloud: PlayCountsPort,
  ) {
    super();
  }

  userId(): Promise<string | null> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.userId());
  }

  pull(): Promise<SyncPlayCount[]> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.pull());
  }

  record(plays: readonly SyncPlayIncrement[]): Promise<SyncPlayCount[]> {
    return pick(this.backend, this.server, this.cloud).then((p) => p.record(plays));
  }
}
