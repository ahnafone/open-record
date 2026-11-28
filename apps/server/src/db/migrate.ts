import type { Sql } from 'postgres';
import { SYNC_MIGRATIONS, type Migration } from './schema';

/** Advisory-lock key: two server processes starting at once migrate one at a time. */
const LOCK_KEY = 'open-record:schema-migrations';

/**
 * Applies the pending migrations in order. Idempotent: applied ids are recorded
 * in `schema_migrations` and skipped, and a session-level advisory lock keeps
 * concurrent starts from racing. Each migration runs with its ledger row in one
 * transaction, so a failed migration leaves no record and stops the start.
 * Returns the ids applied by this call.
 */
export async function runMigrations(
  sql: Sql,
  migrations: readonly Migration[] = SYNC_MIGRATIONS,
): Promise<string[]> {
  const conn = await sql.reserve();
  try {
    await conn`select pg_advisory_lock(hashtext(${LOCK_KEY}))`;
    try {
      await conn`
        create table if not exists schema_migrations (
          id text primary key,
          applied_at timestamptz not null default now()
        )`;
      const done = new Set(
        (await conn<{ id: string }[]>`select id from schema_migrations`).map((r) => r.id),
      );
      const applied: string[] = [];
      for (const migration of migrations) {
        if (done.has(migration.id)) continue;
        // A reserved connection has no begin(): explicit BEGIN/COMMIT on it.
        await conn.unsafe('begin');
        try {
          await conn.unsafe(migration.sql);
          await conn`insert into schema_migrations (id) values (${migration.id})`;
          await conn.unsafe('commit');
        } catch (err) {
          // The original error matters more than a failed rollback; the connection is released either way.
          await conn.unsafe('rollback').catch(() => undefined);
          throw err;
        }
        applied.push(migration.id);
      }
      return applied;
    } finally {
      await conn`select pg_advisory_unlock(hashtext(${LOCK_KEY}))`;
    }
  } finally {
    conn.release();
  }
}
