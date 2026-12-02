import type { ActiveTorrent, TorrentData } from '@clearview/shared';
import type { AppConfig } from '../config';
import { clamp, round1 } from '../util';
import type { TorrentClient } from './torrents';

// Transmission's RPC over HTTP, in its classic form ("session-stats", "torrent-get", ...). Every
// Transmission version understands it; 4.1 added a snake_case JSON-RPC 2.0 form and still accepts this
// one. Read only. Sent without TLS unless TRANSMISSION_URL says https, so keep it on your LAN.

const FIELDS = ['name', 'status', 'percentDone', 'rateDownload', 'eta', 'sizeWhenDone', 'error'];
const MAX_ACTIVE = 5;
const FREE_TTL_MS = 60_000;
const DIR_TTL_MS = 10 * 60_000;

/** torrent `status` values */
const STOPPED = 0;
const CHECK_WAIT = 1;
const CHECKING = 2;
const DOWNLOAD_WAIT = 3;
const DOWNLOADING = 4;
const SEED_WAIT = 5;
const SEEDING = 6;
/** torrent `error` values: 1 is a tracker warning, 2 a tracker error, 3 a problem on this machine */
const LOCAL_ERROR = 3;

export interface RawTorrent {
  name?: string;
  status?: number;
  /** 0 to 1 */
  percentDone?: number;
  /** bytes per second */
  rateDownload?: number;
  /** seconds; negative when there is no estimate */
  eta?: number;
  sizeWhenDone?: number;
  error?: number;
}

export interface RawStats {
  /** bytes per second */
  downloadSpeed?: number;
  uploadSpeed?: number;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export function mapTorrents(torrents: RawTorrent[], stats: RawStats | null, freeBytes: number | null): TorrentData {
  const counts = { total: torrents.length, downloading: 0, seeding: 0, paused: 0, queued: 0, checking: 0, error: 0 };
  for (const t of torrents) {
    // like Deluge's states, these do not overlap: a torrent that cannot run is an error, not "paused"
    if (t.error === LOCAL_ERROR) {
      counts.error++;
      continue;
    }
    switch (t.status) {
      case DOWNLOADING:
        counts.downloading++;
        break;
      case SEEDING:
        counts.seeding++;
        break;
      case STOPPED:
        counts.paused++;
        break;
      case DOWNLOAD_WAIT:
      case SEED_WAIT:
        counts.queued++;
        break;
      case CHECK_WAIT:
      case CHECKING:
        counts.checking++;
        break;
    }
  }

  const active: ActiveTorrent[] = torrents
    .filter((t) => t.status === DOWNLOADING && t.error !== LOCAL_ERROR)
    .sort((a, b) => num(b.rateDownload) - num(a.rateDownload) || num(b.percentDone) - num(a.percentDone))
    .slice(0, MAX_ACTIVE)
    .map((t) => ({
      name: t.name ?? 'unknown',
      progressPct: round1(clamp(num(t.percentDone) * 100, 0, 100)),
      downloadBytesPerSec: num(t.rateDownload),
      // -1 means not available and -2 unknown
      etaSec: num(t.eta) > 0 ? num(t.eta) : null,
      sizeBytes: num(t.sizeWhenDone),
    }));

  return {
    downloadBytesPerSec: num(stats?.downloadSpeed),
    uploadBytesPerSec: num(stats?.uploadSpeed),
    freeBytes,
    counts,
    active,
    clients: ['transmission'],
  };
}

/**
 * Where to send requests. Accepts the address of the web UI as people copy it: with or without
 * /transmission, /transmission/web or /transmission/rpc. An address ending in /rpc is used as given,
 * for servers behind a proxy that changes the path.
 */
export function rpcEndpoint(url: string): string {
  const base = url.replace(/\/+$/, '');
  if (/\/rpc$/i.test(base)) return base;
  return `${base.replace(/\/transmission(\/web)?$/i, '')}/transmission/rpc`;
}

interface RpcReply {
  result?: unknown;
  arguments?: unknown;
  jsonrpc?: unknown;
}

export class TransmissionSource implements TorrentClient {
  readonly name = 'transmission';
  private sessionId: string | null = null;
  private dir: { at: number; value: string | null } | null = null;
  private free: { at: number; value: number | null } | null = null;
  private endpoint: string;

  constructor(private cfg: NonNullable<AppConfig['transmission']>) {
    this.endpoint = rpcEndpoint(cfg.url);
  }

  /**
   * One call. Transmission refuses the first request with HTTP 409 and the session id to send; the call
   * is repeated once with it. Errors never contain the password or the address.
   */
  private async call<T>(method: string, args: object = {}, retry = true): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.sessionId) headers['X-Transmission-Session-Id'] = this.sessionId;
    if (this.cfg.user) headers.Authorization = `Basic ${Buffer.from(`${this.cfg.user}:${this.cfg.password ?? ''}`).toString('base64')}`;

    let res: Response;
    try {
      res = await fetch(this.endpoint, { method: 'POST', headers, body: JSON.stringify({ method, arguments: args }), signal: AbortSignal.timeout(8000) });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      if (e.name === 'TimeoutError') throw new Error('transmission: timed out');
      throw new Error(`transmission: cannot connect${e.cause?.code ? ` (${e.cause.code})` : ''}`);
    }

    if (res.status === 409) {
      const id = res.headers.get('x-transmission-session-id');
      if (!id || !retry) throw new Error('transmission: the server would not accept its session id');
      this.sessionId = id;
      return this.call<T>(method, args, false);
    }
    if (res.status === 401) {
      throw new Error(
        this.cfg.user
          ? 'transmission: wrong username or password (TRANSMISSION_USER, TRANSMISSION_PASSWORD)'
          : 'transmission: it needs a login. Set TRANSMISSION_USER and TRANSMISSION_PASSWORD.',
      );
    }
    if (res.status === 403) throw new Error('transmission: it refused this address. Add the clearview server to rpc-whitelist in its settings.');
    if (res.status === 421) throw new Error('transmission: it refused the host name in TRANSMISSION_URL. Use an IP address, or add the name to rpc-host-whitelist.');
    if (!res.ok) throw new Error(`transmission: HTTP ${res.status}`);

    let body: RpcReply;
    try {
      body = (await res.json()) as RpcReply;
    } catch {
      throw new Error('transmission: response was not JSON, check TRANSMISSION_URL points at its web UI');
    }
    if (body.jsonrpc !== undefined) throw new Error('transmission: this version only accepts the newer JSON-RPC form, which clearview does not speak yet');
    if (body.result !== 'success') throw new Error(`transmission: ${typeof body.result === 'string' ? body.result : 'request failed'}`);
    return (body.arguments ?? {}) as T;
  }

  private async downloadDir(): Promise<string | null> {
    if (this.dir && Date.now() - this.dir.at < DIR_TTL_MS) return this.dir.value;
    const got = await this.call<{ 'download-dir'?: string }>('session-get', { fields: ['download-dir'] });
    const value = typeof got['download-dir'] === 'string' && got['download-dir'] ? got['download-dir'] : null;
    this.dir = { at: Date.now(), value };
    return value;
  }

  /** Free space where downloads go. A bonus: older versions cannot say, and nothing else depends on it. */
  private async freeSpace(): Promise<number | null> {
    if (this.free && Date.now() - this.free.at < FREE_TTL_MS) return this.free.value;
    let value: number | null = null;
    try {
      const path = await this.downloadDir();
      if (path) {
        const got = await this.call<{ 'size-bytes'?: number }>('free-space', { path });
        const bytes = got['size-bytes'];
        value = typeof bytes === 'number' && bytes >= 0 ? bytes : null;
      }
    } catch {
      value = null;
    }
    this.free = { at: Date.now(), value };
    return value;
  }

  async collect(): Promise<TorrentData> {
    const [stats, got, free] = await Promise.all([
      this.call<RawStats>('session-stats'),
      this.call<{ torrents?: RawTorrent[] }>('torrent-get', { fields: FIELDS }),
      this.freeSpace(),
    ]);
    return mapTorrents(got.torrents ?? [], stats, free);
  }
}
