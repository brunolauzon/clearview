import type { TorrentData } from '@clearview/shared';
import { errMsg } from '../util';

/** A download client that can report on its torrents. */
export interface TorrentClient {
  readonly name: string;
  collect(): Promise<TorrentData>;
}

const MAX_ACTIVE = 5;

/** One box for several clients: speeds and counts add up, and the busiest downloads are listed. */
export function mergeTorrents(parts: TorrentData[], failed: NonNullable<TorrentData['failed']> = []): TorrentData {
  const counts = { total: 0, downloading: 0, seeding: 0, paused: 0, queued: 0, checking: 0, error: 0 };
  for (const p of parts) for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] += p.counts[key];
  const free = parts.map((p) => p.freeBytes).filter((n): n is number => n !== null);
  return {
    downloadBytesPerSec: parts.reduce((sum, p) => sum + p.downloadBytesPerSec, 0),
    uploadBytesPerSec: parts.reduce((sum, p) => sum + p.uploadBytesPerSec, 0),
    // clients may share a disk or not: the smallest figure is the one to watch
    freeBytes: free.length > 0 ? Math.min(...free) : null,
    counts,
    active: parts
      .flatMap((p) => p.active)
      .sort((a, b) => b.downloadBytesPerSec - a.downloadBytesPerSec || b.progressPct - a.progressPct)
      .slice(0, MAX_ACTIVE),
    clients: parts.flatMap((p) => p.clients),
    ...(failed.length > 0 ? { failed } : {}),
  };
}

/**
 * Ask every client at once. One that cannot be reached is reported next to the others' numbers; only
 * when none can be reached is it an error.
 */
export async function collectTorrents(clients: TorrentClient[]): Promise<TorrentData> {
  if (clients.length === 1) return clients[0]!.collect();
  const results = await Promise.allSettled(clients.map((c) => c.collect()));
  const parts: TorrentData[] = [];
  const failed: NonNullable<TorrentData['failed']> = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') parts.push(r.value);
    else failed.push({ client: clients[i]!.name, error: errMsg(r.reason) });
  });
  if (parts.length === 0) throw new Error(failed.map((f) => f.error).join(' · '));
  return mergeTorrents(parts, failed);
}
