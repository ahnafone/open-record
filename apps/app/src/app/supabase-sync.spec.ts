import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseAuth } from './supabase-auth';
import { SupabaseSync } from './supabase-sync';

/**
 * A minimal PostgREST stand-in: every query is thenable and resolves empty.
 * `synced` decides whether the `synced_at` column exists; selecting it when it
 * does not gives the Postgres missing-column error (42703). `gte` calls are
 * recorded, so a test can see whether a pull filtered by stamp.
 */
function fakeClient(synced: boolean) {
  const gte: Array<[string, string]> = [];
  const from = vi.fn(() => {
    let cols = '';
    const run = async () =>
      cols.includes('synced_at') && !synced
        ? { data: null, error: { code: '42703', message: 'column does not exist' } }
        : { data: [], error: null };
    const chain: Record<string, unknown> = {
      select: (c: string) => {
        cols = c;
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      in: () => chain,
      range: () => chain,
      gte: (column: string, value: string) => {
        gte.push([column, value]);
        return chain;
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        run().then(resolve, reject),
    };
    return chain;
  });
  return { client: { from } as unknown as SupabaseClient, gte };
}

function syncWith(synced: boolean) {
  const { client, gte } = fakeClient(synced);
  const auth = {
    sharedClient: async () => client,
    accessToken: async () => 'tok',
  } as unknown as SupabaseAuth;
  return { port: new SupabaseSync(auth), gte };
}

describe('SupabaseSync stamp modes', () => {
  it('synced_at project: stamp-basis cursor, no clock, id "supabase"', async () => {
    const { port } = syncWith(true);
    await expect(port.backend()).resolves.toBe('supabase');
    await expect(port.cursorBasis()).resolves.toBe('stamp');
    await expect(port.pull()).resolves.toMatchObject({ cursor: expect.any(String) });
  });

  it('updated_at fallback: own ledger id, no cursor, no head, and a since is ignored', async () => {
    // Regression: the fallback stamps are client clocks. A cursor here let polls
    // skip and an incremental pull miss an offline edit with an old updated_at.
    const { port, gte } = syncWith(false);
    await expect(port.backend()).resolves.toBe('supabase:updated_at');
    await expect(port.head()).resolves.toBeNull();

    const snapshot = await port.pull({ since: '2026-01-01T00:00:00.000Z' });
    expect(snapshot.cursor).toBeUndefined();
    expect(gte).toEqual([]);
  });
});
