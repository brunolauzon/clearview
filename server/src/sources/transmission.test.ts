import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapTorrents, rpcEndpoint, TransmissionSource, type RawTorrent } from './transmission';

const t = (over: RawTorrent): RawTorrent => ({ name: 't', status: 6, percentDone: 1, rateDownload: 0, eta: -1, sizeWhenDone: 1000, error: 0, ...over });

describe('mapTorrents', () => {
  it('counts by status and lists downloading torrents fastest first', () => {
    const out = mapTorrents(
      [
        t({ name: 'slow', status: 4, percentDone: 0.1004, rateDownload: 10, eta: 600 }),
        t({ name: 'fast', status: 4, percentDone: 1.4, rateDownload: 999, eta: -2 }),
        t({ status: 6 }),
        t({ status: 6 }),
        t({ status: 0 }),
        t({ status: 3 }),
        t({ status: 5 }),
        t({ status: 1 }),
        t({ status: 2 }),
        t({ status: 0, error: 3 }),
        t({ status: 6, error: 2 }), // a tracker complaint is not a failure of this torrent
      ],
      { downloadSpeed: 1009, uploadSpeed: 55 },
      5000,
    );
    expect(out.counts).toEqual({ total: 11, downloading: 2, seeding: 3, paused: 1, queued: 2, checking: 2, error: 1 });
    expect(out.active.map((a) => a.name)).toEqual(['fast', 'slow']);
    expect(out.active[0]).toMatchObject({ progressPct: 100, etaSec: null }); // clamped; a negative eta is no estimate
    expect(out.active[1]).toMatchObject({ progressPct: 10, etaSec: 600, downloadBytesPerSec: 10, sizeBytes: 1000 });
    expect(out).toMatchObject({ downloadBytesPerSec: 1009, uploadBytesPerSec: 55, freeBytes: 5000, clients: ['transmission'] });
  });

  it('shows at most five, and copes with nothing', () => {
    const many = Array.from({ length: 9 }, (_, i) => t({ name: `n${i}`, status: 4, rateDownload: i }));
    expect(mapTorrents(many, null, null).active).toHaveLength(5);
    expect(mapTorrents([], null, null)).toMatchObject({ counts: { total: 0 }, active: [], freeBytes: null, downloadBytesPerSec: 0 });
  });
});

describe('rpcEndpoint', () => {
  it('accepts the web UI address however it was copied', () => {
    const want = 'http://nas:9091/transmission/rpc';
    for (const url of ['http://nas:9091', 'http://nas:9091/', 'http://nas:9091/transmission', 'http://nas:9091/transmission/', 'http://nas:9091/transmission/web/', want]) {
      expect(rpcEndpoint(url), url).toBe(want);
    }
    expect(rpcEndpoint('https://proxy.local/tr/rpc')).toBe('https://proxy.local/tr/rpc');
    expect(rpcEndpoint('http://nas:9091/lab')).toBe('http://nas:9091/lab/transmission/rpc');
  });
});

describe('TransmissionSource', () => {
  afterEach(() => vi.unstubAllGlobals());

  const SESSION = 'abc123';
  const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

  /** a Transmission that insists on a session id first, and optionally on a login */
  function fakeTransmission(opts: { login?: [string, string]; torrents?: unknown[]; failMethod?: string; reply?: object } = {}) {
    const calls: { method: string; args: Record<string, unknown>; session: string | null; auth: string | null }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      const { method, arguments: args } = JSON.parse(String(init.body)) as { method: string; arguments: Record<string, unknown> };
      expect(url).toBe('http://nas:9091/transmission/rpc');
      const session = headers['X-Transmission-Session-Id'] ?? null;
      const auth = headers.Authorization ?? null;
      if (opts.login && auth !== basic(...opts.login)) return new Response('', { status: 401 });
      if (session !== SESSION) return new Response('', { status: 409, headers: { 'X-Transmission-Session-Id': SESSION } });
      calls.push({ method, args, session, auth });
      const ok = (a: object) => new Response(JSON.stringify({ result: 'success', arguments: a }));
      if (opts.reply) return new Response(JSON.stringify(opts.reply));
      if (method === opts.failMethod) return new Response(JSON.stringify({ result: 'method not recognized', arguments: {} }));
      if (method === 'session-stats') return ok({ downloadSpeed: 500, uploadSpeed: 70, activeTorrentCount: 1 });
      if (method === 'torrent-get') return ok({ torrents: opts.torrents ?? [t({ status: 4, percentDone: 0.5, rateDownload: 500, eta: 120 })] });
      if (method === 'session-get') return ok({ 'download-dir': '/downloads' });
      if (method === 'free-space') return ok({ path: args.path, 'size-bytes': 123456 });
      return new Response(JSON.stringify({ result: 'no such method' }));
    });
    return calls;
  }
  const source = (extra: { user?: string | null; password?: string | null } = {}) =>
    new TransmissionSource({ url: 'http://nas:9091', user: null, password: null, ...extra });

  it('takes the session id from the first refusal and keeps using it', async () => {
    const calls = fakeTransmission();
    const client = source();
    const out = await client.collect();
    expect(out).toMatchObject({ downloadBytesPerSec: 500, uploadBytesPerSec: 70, freeBytes: 123456 });
    expect(out.active[0]).toMatchObject({ progressPct: 50, etaSec: 120 });
    expect(calls.every((c) => c.session === SESSION)).toBe(true);
    expect(calls.find((c) => c.method === 'torrent-get')?.args.fields).toContain('percentDone');
    expect(calls.find((c) => c.method === 'free-space')?.args).toEqual({ path: '/downloads' });

    const before = calls.length;
    await client.collect();
    // the second round asks only for the numbers that change: free space and the folder are remembered
    expect(calls.slice(before).map((c) => c.method).sort()).toEqual(['session-stats', 'torrent-get']);
  });

  it('sends the login when there is one, and never repeats the password', async () => {
    const calls = fakeTransmission({ login: ['lab', 'hunter2-secret'] });
    await expect(source({ user: 'lab', password: 'hunter2-secret' }).collect()).resolves.toMatchObject({ downloadBytesPerSec: 500 });
    expect(calls[0]!.auth).toBe(basic('lab', 'hunter2-secret'));

    const error = await source({ user: 'lab', password: 'wrong-secret' }).collect().catch((e: Error) => e.message);
    expect(error).toMatch(/wrong username or password/);
    expect(error).not.toContain('wrong-secret');
    await expect(source().collect()).rejects.toThrow(/needs a login/);
  });

  it('still reports the torrents when free space is not available', async () => {
    fakeTransmission({ failMethod: 'free-space' });
    await expect(source().collect()).resolves.toMatchObject({ freeBytes: null, downloadBytesPerSec: 500 });
  });

  it('explains refusals and failures', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 403 }));
    await expect(source().collect()).rejects.toThrow(/rpc-whitelist/);
    vi.stubGlobal('fetch', async () => new Response('', { status: 421 }));
    await expect(source().collect()).rejects.toThrow(/rpc-host-whitelist/);
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 200 }));
    await expect(source().collect()).rejects.toThrow(/not JSON/);
    vi.stubGlobal('fetch', async () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })));
    await expect(source().collect()).rejects.toThrow('transmission: cannot connect (ECONNREFUSED)');
    fakeTransmission({ reply: { result: 'http error 500: Internal Server Error' } });
    await expect(source().collect()).rejects.toThrow('transmission: http error 500: Internal Server Error');
    fakeTransmission({ reply: { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' }, id: null } });
    await expect(source().collect()).rejects.toThrow(/JSON-RPC/);
  });

  it('gives up when the session id is refused again', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 409, headers: { 'X-Transmission-Session-Id': 'again' } }));
    await expect(source().collect()).rejects.toThrow(/session id/);
  });
});
