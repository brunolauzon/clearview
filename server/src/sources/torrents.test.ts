import { describe, expect, it } from 'vitest';
import type { TorrentData } from '@clearview/shared';
import { collectTorrents, mergeTorrents, type TorrentClient } from './torrents';

const data = (over: Partial<TorrentData> & { client: string }): TorrentData => {
  const { client, ...rest } = over;
  return {
    downloadBytesPerSec: 100,
    uploadBytesPerSec: 10,
    freeBytes: 1000,
    counts: { total: 3, downloading: 1, seeding: 2, paused: 0, queued: 0, checking: 0, error: 0 },
    active: [],
    clients: [client],
    ...rest,
  };
};
const active = (name: string, downloadBytesPerSec: number) => ({ name, progressPct: 50, downloadBytesPerSec, etaSec: 60, sizeBytes: 1 });
const client = (name: string, run: () => Promise<TorrentData>): TorrentClient => ({ name, collect: run });

describe('mergeTorrents', () => {
  it('adds the figures up and lists the busiest downloads of both', () => {
    const a = data({ client: 'deluge', downloadBytesPerSec: 300, freeBytes: 5000, active: [active('a1', 200), active('a2', 100)] });
    const b = data({
      client: 'transmission',
      downloadBytesPerSec: 50,
      uploadBytesPerSec: 5,
      freeBytes: 2000,
      counts: { total: 2, downloading: 1, seeding: 0, paused: 1, queued: 0, checking: 0, error: 1 },
      active: [active('b1', 150)],
    });
    expect(mergeTorrents([a, b])).toEqual({
      downloadBytesPerSec: 350,
      uploadBytesPerSec: 15,
      freeBytes: 2000, // the smaller disk
      counts: { total: 5, downloading: 2, seeding: 2, paused: 1, queued: 0, checking: 0, error: 1 },
      active: [active('a1', 200), active('b1', 150), active('a2', 100)],
      clients: ['deluge', 'transmission'],
    });
  });

  it('keeps free space unknown only when every client says so, and caps the list at five', () => {
    expect(mergeTorrents([data({ client: 'a', freeBytes: null }), data({ client: 'b', freeBytes: null })]).freeBytes).toBeNull();
    expect(mergeTorrents([data({ client: 'a', freeBytes: null }), data({ client: 'b', freeBytes: 7 })]).freeBytes).toBe(7);
    const many = Array.from({ length: 4 }, (_, i) => active(`n${i}`, i));
    expect(mergeTorrents([data({ client: 'a', active: many }), data({ client: 'b', active: many })]).active).toHaveLength(5);
  });
});

describe('collectTorrents', () => {
  it('returns a single client as it is', async () => {
    const only = data({ client: 'deluge' });
    expect(await collectTorrents([client('deluge', async () => only)])).toBe(only);
  });

  it('shows the client that works beside the one that does not', async () => {
    const out = await collectTorrents([
      client('deluge', async () => data({ client: 'deluge' })),
      client('transmission', async () => Promise.reject(new Error('transmission: cannot connect (ECONNREFUSED)'))),
    ]);
    expect(out.clients).toEqual(['deluge']);
    expect(out.failed).toEqual([{ client: 'transmission', error: 'transmission: cannot connect (ECONNREFUSED)' }]);
    expect(out.counts.total).toBe(3);
  });

  it('is an error only when no client can be read', async () => {
    await expect(
      collectTorrents([
        client('deluge', async () => Promise.reject(new Error('deluge: wrong password'))),
        client('transmission', async () => Promise.reject(new Error('transmission: timed out'))),
      ]),
    ).rejects.toThrow('deluge: wrong password · transmission: timed out');
  });
});
