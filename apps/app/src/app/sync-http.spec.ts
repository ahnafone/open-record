import type { HttpRequest, HttpResponse, HttpTransport } from '@open-record/providers/remote';
import { describe, expect, it, vi } from 'vitest';
import { HttpSyncPort, SyncHttp, type SyncAuth } from './sync-http';

const SERVER = 'https://srv.example';

/** A transport that answers each call with the next queued response. */
function fakeTransport(...responses: Array<{ status: number; data?: unknown }>) {
  const request = vi.fn<(req: HttpRequest) => Promise<HttpResponse>>(async () => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return { status: next.status, headers: {}, data: next.data };
  });
  return { request, transport: { request } as unknown as HttpTransport };
}

/** Sign-in stand-in: a session token and one refresh. */
function fakeAuth(token: string | null, refreshed: string | null) {
  const accessToken = vi.fn(async () => token);
  const refreshAccessToken = vi.fn(async () => refreshed);
  const auth = { accessToken, refreshAccessToken, sharedClient: vi.fn(async () => null) };
  return { accessToken, refreshAccessToken, auth: auth as unknown as SyncAuth };
}

const LIBRARY_ROW = {
  track_id: 'trk1',
  provider_id: 'remote',
  title: 'Song',
  artist: 'Artist',
  album: null,
  year: null,
  genre: null,
  duration_sec: 200,
  art_url: null,
  isrc: null,
  spotify_id: null,
  source_site: null,
  source_url: null,
  source_id: null,
  saved: true,
  saved_at: '2026-01-02T00:00:00.000Z',
  updated_at: '2026-01-03T00:00:00.000Z',
  deleted_at: null,
};

describe('HttpSyncPort', () => {
  it('sends pull since as a query and maps the rows', async () => {
    const { request, transport } = fakeTransport({
      status: 200,
      data: { library: [LIBRARY_ROW], playlists: [], playlistTracks: [], importSessions: [] },
    });
    const { auth } = fakeAuth('tok', null);
    const port = new HttpSyncPort(
      new SyncHttp({ baseUrl: async () => SERVER, auth, transport }),
      auth,
    );

    const snapshot = await port.pull({ since: '2026-01-01T00:00:00.000Z' });

    expect(request).toHaveBeenCalledTimes(1);
    const sent = request.mock.calls[0][0];
    expect(sent.method).toBe('GET');
    expect(sent.url).toBe(`${SERVER}/sync/pull?since=2026-01-01T00%3A00%3A00.000Z`);
    expect(snapshot.library).toHaveLength(1);
    expect(snapshot.library[0]).toMatchObject({
      trackId: 'trk1',
      saved: true,
      updatedAt: Date.parse(LIBRARY_ROW.updated_at),
    });
  });

  it('maps the pull cursor, and drops a non-ISO one', async () => {
    const { auth } = fakeAuth('tok', null);
    const good = fakeTransport({
      status: 200,
      data: { library: [], cursor: '2026-03-01T10:00:00.000Z' },
    });
    const goodPort = new HttpSyncPort(
      new SyncHttp({ baseUrl: async () => SERVER, auth, transport: good.transport }),
      auth,
    );
    await expect(goodPort.pull({})).resolves.toMatchObject({
      cursor: '2026-03-01T10:00:00.000Z',
    });

    const bad = fakeTransport({ status: 200, data: { library: [], cursor: 'not-a-date' } });
    const badPort = new HttpSyncPort(
      new SyncHttp({ baseUrl: async () => SERVER, auth, transport: bad.transport }),
      auth,
    );
    const snapshot = await badPort.pull({});
    expect(snapshot.cursor).toBeUndefined();
  });

  it.each<[number, unknown, Record<string, string>, string]>([
    [413, { error: 'too-large' }, {}, 'The sync data is too large for the server.'],
    [
      422,
      { error: 'quota-exceeded', quota: 'library', limit: 5000 },
      {},
      'Sync limit reached for library (5000).',
    ],
    [409, { error: 'conflict' }, {}, 'The sync server reported a conflict. Sync will retry.'],
    [
      429,
      { error: 'too-many-requests' },
      { 'retry-after': '42' },
      'Too many sync requests. Try again in 42 s.',
    ],
    [
      429,
      { error: 'too-many-requests' },
      {},
      'Too many sync requests. Sync will retry shortly.',
    ],
  ])('shows a friendly message for status %i', async (status, data, headers, message) => {
    const request = vi.fn(async () => ({ status, headers, data }));
    const transport = { request } as unknown as HttpTransport;
    const { auth } = fakeAuth('tok', null);
    const port = new HttpSyncPort(
      new SyncHttp({ baseUrl: async () => SERVER, auth, transport }),
      auth,
    );
    await expect(port.pull({})).rejects.toThrow(message);
  });

  it('deletes account data with the captured token and no refresh retry', async () => {
    const { request, transport } = fakeTransport({ status: 204 });
    const { accessToken, refreshAccessToken, auth } = fakeAuth('live-token', 'new-token');
    const http = new SyncHttp({ baseUrl: async () => SERVER, auth, transport });

    await http.deleteAccountData('captured-token');

    expect(accessToken).not.toHaveBeenCalled();
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({
      method: 'DELETE',
      url: `${SERVER}/sync/account-data`,
      headers: { authorization: 'Bearer captured-token' },
    });
  });

  it('maps the head probe to its updatedAt (null when absent)', async () => {
    const { auth } = fakeAuth('tok', null);
    const first = fakeTransport({ status: 200, data: { updatedAt: '2026-02-01T00:00:00.000Z' } });
    const port = new HttpSyncPort(
      new SyncHttp({ baseUrl: async () => SERVER, auth, transport: first.transport }),
      auth,
    );
    await expect(port.head()).resolves.toBe('2026-02-01T00:00:00.000Z');
    expect(first.request.mock.calls[0][0].url).toBe(`${SERVER}/sync/head`);

    const empty = fakeTransport({ status: 200, data: {} });
    const emptyPort = new HttpSyncPort(
      new SyncHttp({ baseUrl: async () => SERVER, auth, transport: empty.transport }),
      auth,
    );
    await expect(emptyPort.head()).resolves.toBeNull();
  });

  it('refreshes the session once on 401 and retries with the new token', async () => {
    const { request, transport } = fakeTransport(
      { status: 401, data: { error: 'unauthorized' } },
      { status: 200, data: { updatedAt: null } },
    );
    const { accessToken, refreshAccessToken, auth } = fakeAuth('old-token', 'new-token');
    const port = new HttpSyncPort(
      new SyncHttp({ baseUrl: async () => SERVER, auth, transport }),
      auth,
    );

    await expect(port.head()).resolves.toBeNull();

    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(accessToken).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][0].headers?.['authorization']).toBe('Bearer old-token');
    expect(request.mock.calls[1][0].headers?.['authorization']).toBe('Bearer new-token');
  });
});
