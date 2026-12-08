import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';

export class TransportError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TransportError';
  }
}

export interface LookupRecord {
  address: string;
  family: number;
}

export type LookupAllFn = (
  hostname: string,
  options: { all: true },
) => Promise<LookupRecord[]>;

export interface FetchRemoteImageOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  lookupFn?: LookupAllFn;
  fetchFn?: typeof fetch;
}

export function normalizeTmpfilesUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'tmpfiles.org' || host === 'www.tmpfiles.org') {
      const path = parsed.pathname;
      if (!path.startsWith('/dl/') && !path.startsWith('/api/')) {
        const match = path.match(/^\/([^/]+)\/([^/]+)$/);
        if (match) {
          return `https://tmpfiles.org/dl/${match[1]}/${match[2]}${parsed.search}`;
        }
      }
    }
  } catch {
    return rawUrl;
  }
  return rawUrl;
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isPublicIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  const first = n >>> 24;
  const second = (n >>> 16) & 0xff;
  const third = (n >>> 8) & 0xff;

  if (first === 0) return false; // 0.0.0.0/8
  if (first === 10) return false; // 10.0.0.0/8
  if (first === 100 && second >= 64 && second <= 127) return false; // 100.64.0.0/10 CGNAT
  if (first === 127) return false; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return false; // 169.254.0.0/16 link-local/metadata
  if (first === 172 && second >= 16 && second <= 31) return false; // 172.16.0.0/12
  if (first === 192 && second === 0 && third === 0) return false; // 192.0.0.0/24
  if (first === 192 && second === 0 && third === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (first === 192 && second === 168) return false; // 192.168.0.0/16
  if (first === 198 && (second === 18 || second === 19)) return false; // 198.18.0.0/15
  if (first === 198 && second === 51 && third === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (first === 203 && second === 0 && third === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (first >= 224) return false; // multicast & reserved 224.0.0.0/4+
  return true;
}

function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.toLowerCase();
  const [leftRaw, rightRaw] = ip.split('::');
  if (ip.split('::').length > 2) return null;

  const parseSegment = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes('.')) {
        if (i !== parts.length - 1 || !net.isIPv4(part)) return null;
        const v4 = ipv4ToInt(part);
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        out.push(parseInt(part, 16));
      }
    }
    return out;
  };

  const left = parseSegment(leftRaw);
  const right = rightRaw !== undefined ? parseSegment(rightRaw) : [];
  if (!left || !right) return null;

  if (rightRaw === undefined) {
    return left.length === 8 ? left : null;
  }

  const zeros = 8 - left.length - right.length;
  if (zeros < 1) return null;
  return [...left, ...new Array<number>(zeros).fill(0), ...right];
}

function isPublicIpv6(ip: string): boolean {
  const groups = parseIpv6Groups(ip);
  if (!groups) return false;

  const allZero = groups.every((g) => g === 0);
  if (allZero) return false; // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return false; // ::1

  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), or NAT64 (64:ff9b::/96)
  const isV4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
  const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (isV4Mapped || isNat64) {
    const v4 = `${groups[6] >>> 8}.${groups[6] & 0xff}.${groups[7] >>> 8}.${groups[7] & 0xff}`;
    return isPublicIpv4(v4);
  }

  if ((groups[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
  if ((groups[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((groups[0] & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false; // 2001:db8::/32 docs
  return true;
}

export function isPublicIp(rawIp: string): boolean {
  const stripped = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(stripped);
  if (version === 4) return isPublicIpv4(stripped);
  if (version === 6) return isPublicIpv6(stripped);
  return false;
}

async function resolveAndValidateHost(hostname: string, lookupFn: LookupAllFn): Promise<LookupRecord[]> {
  const cleanHost = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(cleanHost) !== 0) {
    if (!isPublicIp(cleanHost)) {
      throw new TransportError(400, 'SSRF_BLOCKED', 'Access to private or reserved IP addresses is forbidden');
    }
    return [{ address: cleanHost, family: net.isIP(cleanHost) }];
  }

  let records: LookupRecord[];
  try {
    records = await lookupFn(cleanHost, { all: true });
  } catch {
    throw new TransportError(400, 'DNS_LOOKUP_FAILED', 'Could not resolve remote image host');
  }

  if (!records || records.length === 0) {
    throw new TransportError(400, 'DNS_LOOKUP_FAILED', 'Remote image host resolved to no addresses');
  }

  for (const rec of records) {
    if (!isPublicIp(rec.address)) {
      throw new TransportError(400, 'SSRF_BLOCKED', 'Remote host resolved to a restricted IP address');
    }
  }

  return records;
}

function pinnedNodeFetch(
  url: URL,
  pinnedRecords: LookupRecord[],
  signal: AbortSignal,
): Promise<Response> {
  const primary = pinnedRecords[0];
  return new Promise((resolve, reject) => {
    const onResponse = (res: http.IncomingMessage) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }

      const status = res.statusCode ?? 502;
      const body = status >= 300 && status < 400 ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      if (body === null) res.resume();
      resolve(new Response(body, { status, headers }));
    };

    const reqOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        'User-Agent': 'image-conv-comp/1.0',
        Accept: 'image/*,*/*;q=0.8',
      },
      lookup: ((
        _hostname: string,
        options: { all?: boolean },
        cb: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
      ) => {
        if (options?.all) {
          cb(null, pinnedRecords.map((r) => ({ address: r.address, family: r.family })));
        } else {
          cb(null, primary.address, primary.family);
        }
      }) as net.LookupFunction,
    };

    const req =
      url.protocol === 'https:'
        ? https.request(reqOptions, onResponse)
        : http.request(reqOptions, onResponse);

    const onAbort = () => {
      req.destroy(new TransportError(504, 'FETCH_TIMEOUT', 'Remote image fetch timed out'));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      signal.removeEventListener('abort', onAbort);
    });
    req.end();
  });
}

async function readStreamWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  const clHeader = res.headers.get('content-length');
  if (clHeader) {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel();
      throw new TransportError(413, 'PAYLOAD_TOO_LARGE', `Remote image exceeds max size of ${maxBytes} bytes`);
    }
  }

  if (!res.body) {
    return Buffer.alloc(0);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TransportError(413, 'PAYLOAD_TOO_LARGE', `Remote image exceeds max size of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

export async function fetchRemoteImage(
  rawUrl: string,
  opts: FetchRemoteImageOptions,
): Promise<{ buffer: Buffer; finalUrl: string; contentType: string | null }> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxRedirects = opts.maxRedirects ?? 3;
  const lookupFn: LookupAllFn =
    opts.lookupFn ?? ((host, options) => dnsLookup(host, options));

  let currentUrl = normalizeTmpfilesUrl(rawUrl.trim());
  const signal = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new TransportError(400, 'INVALID_URL', 'Invalid image URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TransportError(400, 'INVALID_URL', 'Only http and https URLs are supported');
    }

    if (parsed.username || parsed.password) {
      throw new TransportError(400, 'INVALID_URL', 'Credentials inside image URL are not allowed');
    }

    const pinned = await resolveAndValidateHost(parsed.hostname, lookupFn);

    let res: Response;
    try {
      res = opts.fetchFn
        ? await opts.fetchFn(currentUrl, { redirect: 'manual', signal })
        : await pinnedNodeFetch(parsed, pinned, signal);
    } catch (err) {
      if (err instanceof TransportError) throw err;
      throw new TransportError(502, 'FETCH_FAILED', 'Failed to fetch remote image');
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new TransportError(502, 'FETCH_FAILED', 'Redirect response missing Location header');
      }
      if (hop === maxRedirects) {
        throw new TransportError(400, 'TOO_MANY_REDIRECTS', 'Too many HTTP redirects while fetching image');
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new TransportError(502, 'FETCH_FAILED', 'Upstream returned malformed redirect Location');
      }
      currentUrl = normalizeTmpfilesUrl(nextUrl);
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel();
      throw new TransportError(502, 'UPSTREAM_ERROR', `Remote server returned HTTP ${res.status}`);
    }

    let buffer: Buffer;
    try {
      buffer = await readStreamWithLimit(res, opts.maxBytes);
    } catch (err) {
      if (err instanceof TransportError) throw err;
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new TransportError(504, 'FETCH_TIMEOUT', 'Remote image fetch timed out');
      }
      throw new TransportError(502, 'FETCH_FAILED', 'Failed while reading remote image stream');
    }
    if (buffer.length === 0) {
      throw new TransportError(400, 'EMPTY_IMAGE', 'Remote URL returned an empty body');
    }

    return {
      buffer,
      finalUrl: currentUrl,
      contentType: res.headers.get('content-type'),
    };
  }

  throw new TransportError(400, 'TOO_MANY_REDIRECTS', 'Too many HTTP redirects while fetching image');
}
