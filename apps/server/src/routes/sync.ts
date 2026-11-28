import type { FastifyError, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { requireAccount } from '../plugins/auth';
import { createFixedWindow } from '../services/fixed-window';
import {
  SYNC_LIMITS,
  SyncQuotaError,
  latestPerKey,
  ms,
  normalizeExclusions,
  normalizePlays,
} from '../services/sync-rows';
import {
  SyncInputError,
  arrayOf,
  optionalTime,
  parseImportSession,
  parseLibraryRow,
  parsePlaylist,
  parseStackChange,
} from '../services/sync-validate';
import type { RouteOptions } from './index';

/** Per-user request budget window for /sync (SYNC_RATE_LIMIT_MAX per window). */
const WINDOW_MS = 60_000;
const MAX_KEYS = 10_000;

/**
 * Route config for every /sync route. `rateLimit: false` takes them out of the
 * global RATE_LIMIT_MAX limiter, so SYNC_RATE_LIMIT_MAX is the only per-user cap
 * on /sync and can be set above or below RATE_LIMIT_MAX.
 */
const SYNC_CONFIG = { rateLimit: false } as const;

type Obj = Record<string, unknown>;

/** The request body as a JSON object; anything else is a 400. */
function bodyOf(request: FastifyRequest): Obj {
  const value = request.body;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SyncInputError('body must be a JSON object');
  }
  return value as Obj;
}

/** Account id of a /sync request. The onRequest hook has already refused the static token. */
function accountOf(request: FastifyRequest): string {
  if (request.userId === null) throw new Error('sync route reached without an account');
  return request.userId;
}

/**
 * Account sync API (`/sync/*`), backed by the server's Postgres. Registered only
 * when `RouteOptions.sync` is set (DATABASE_URL). Every route needs a signed-in
 * user: the account is the verified JWT `sub`, never a body or query field.
 * Contract: docs/sync-api.md.
 */
export const syncRoutes: FastifyPluginAsync<RouteOptions> = async (app, options) => {
  const store = options.sync;
  if (!store) return;

  const budget = createFixedWindow({
    max: options.config.syncRateLimitMax,
    windowMs: WINDOW_MS,
    maxKeys: MAX_KEYS,
  });

  // onRequest, not preHandler: the account check and the per-user budget run before
  // Fastify reads and parses the body, so a throttled client never costs a parse
  // (and an oversized body from it never reaches the 413 check).
  app.addHook('onRequest', async (request, reply) => {
    await requireAccount(request, reply);
    if (reply.sent) return reply;
    const retryAfter = budget(`user:${accountOf(request)}`);
    if (retryAfter > 0) {
      reply.header('Retry-After', String(retryAfter));
      return reply.code(429).send({ error: 'too-many-requests' });
    }
    return undefined;
  });

  // Contract errors are 400, quota refusals 422 and an oversized body 413; anything
  // else is a 500 with no detail, so database text never reaches the client.
  app.setErrorHandler(async (err, request, reply) => {
    const error = err as FastifyError;
    if (error instanceof SyncInputError) {
      return reply.code(400).send({ error: 'invalid-body', detail: error.message });
    }
    if (error instanceof SyncQuotaError) {
      return reply
        .code(422)
        .send({ error: 'quota-exceeded', quota: error.quota, limit: error.limit });
    }
    if (error.statusCode === 413) {
      return reply.code(413).send({ error: 'payload-too-large' });
    }
    if (typeof error.statusCode === 'number' && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: error.code ?? 'bad-request' });
    }
    request.log.error({ err: error }, 'sync request failed');
    return reply.code(500).send({ error: 'internal-error' });
  });

  app.get('/sync/head', { config: SYNC_CONFIG }, async (request) => ({
    updatedAt: await store.head(accountOf(request)),
  }));

  app.get<{ Querystring: { since?: unknown } }>(
    '/sync/pull',
    { config: SYNC_CONFIG },
    async (request) => {
      const since = optionalTime(request.query.since, 'since');
      return store.pull(accountOf(request), since);
    },
  );

  app.post(
    '/sync/push',
    { bodyLimit: SYNC_LIMITS.pushBodyBytes, config: SYNC_CONFIG },
    async (request) => {
      const body = bodyOf(request);
      // Parsed before any write, so a bad row changes nothing.
      const library = latestPerKey(
        arrayOf(body['library'], 'library', SYNC_LIMITS.libraryPerPush).map(parseLibraryRow),
        (r) => r.track_id,
        (r) => ms(r.updated_at),
      );
      const playlists = arrayOf(body['playlists'], 'playlists', SYNC_LIMITS.playlistsPerPush).map(
        parsePlaylist,
      );
      const sessions = latestPerKey(
        arrayOf(body['importSessions'], 'importSessions', SYNC_LIMITS.sessionsPerPush).map(
          parseImportSession,
        ),
        (r) => r.id,
        (r) => ms(r.updated_at),
      );
      const userId = accountOf(request);
      // Each part is last-write-wins, so a retry after a 422 is safe. Parts that came
      // before the refused one in this call may already be stored.
      await store.pushLibrary(userId, library);
      const results = await store.pushPlaylists(userId, playlists);
      await store.pushSessions(userId, sessions);
      return { playlists: results };
    },
  );

  app.get('/sync/play-counts', { config: SYNC_CONFIG }, async (request) => ({
    playCounts: await store.playCounts(accountOf(request)),
  }));

  app.post(
    '/sync/play-counts/record',
    { bodyLimit: SYNC_LIMITS.playsBodyBytes, config: SYNC_CONFIG },
    async (request) => {
      const entries = arrayOf(bodyOf(request)['plays'], 'plays', SYNC_LIMITS.playsPerRecord);
      const now = Date.now();
      const totals = await store.recordPlays(accountOf(request), normalizePlays(entries, now), now);
      return { totals };
    },
  );

  app.get('/sync/stack', { config: SYNC_CONFIG }, async (request) => ({
    stack: await store.stack(accountOf(request)),
  }));

  app.post(
    '/sync/stack',
    { bodyLimit: SYNC_LIMITS.stackBodyBytes, config: SYNC_CONFIG },
    async (request, reply) => {
      const { change, rejected } = parseStackChange(bodyOf(request));
      const result = await store.pushStack(accountOf(request), change);
      const refused = [...new Set([...rejected, ...result.rejected])];
      if (result.full.length) {
        // The moves in this call were skipped: the client retries them after freeing room.
        return reply.code(409).send({ error: 'stack_full', full: result.full, rejected: refused });
      }
      return { rejected: refused };
    },
  );

  app.get<{ Querystring: { since?: unknown } }>(
    '/sync/exclusions',
    { config: SYNC_CONFIG },
    async (request) => {
      const since = optionalTime(request.query.since, 'since');
      const { exclusions, cursor } = await store.exclusions(accountOf(request), since, Date.now());
      return { exclusions, cursor };
    },
  );

  app.post('/sync/exclusions', { config: SYNC_CONFIG }, async (request, reply) => {
    const entries = arrayOf(
      bodyOf(request)['exclusions'],
      'exclusions',
      SYNC_LIMITS.exclusionsPerRecord,
    );
    const now = Date.now();
    await store.recordExclusions(accountOf(request), normalizeExclusions(entries, now), now);
    return reply.code(204).send();
  });

  // skipGate: a removed account (its access request is gone) must still be able to
  // clear its rows. The JWT is verified and the delete is scoped to its `sub`.
  app.delete(
    '/sync/account-data',
    { config: { ...SYNC_CONFIG, skipGate: true } },
    async (request, reply) => {
      await store.deleteAccountData(accountOf(request));
      return reply.code(204).send();
    },
  );
};
