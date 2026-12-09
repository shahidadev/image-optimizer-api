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
    public readonly details?: unknown,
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

export interface PublicRequestOptions {
  method?: 'GET' | 'POST' | 'PUT';
  headers?: Record<string, string>;
  body?: Buffer;
  maxResponseBytes: number;
  abortOnOverflow?: boolean;
  timeoutMs?: number;
  allowRedirects?: boolean;
  maxRedirects?: number;
  lookupFn?: LookupAllFn;
  fetchFn?: typeof fetch;
}

export interface PublicResponseResult {
  status: number;
  ok: boolean;
  finalUrl: string;
  headers: Headers;
  buffer: Buffer;
  truncated: boolean;
}

export interface FetchRemoteImageOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  lookupFn?: LookupAllFn;
  fetchFn?: typeof fetch;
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

  if (first === 0) return false;
  if (first === 10) return false;
  if (first === 100 && second >= 64 && second <= 127) return false;
  if (first === 127) return false;
  if (first === 169 && second === 254) return false;
  if (first === 172 && second >= 16 && second <= 31) return false;
  if (first === 192 && second === 0 && third === 0) return false;
  if (first === 192 && second === 0 && third === 2) return false;
  if (first === 192 && second === 168) return false;
  if (first === 198 && (second === 18 || second === 19)) return false;
  if (first === 198 && second === 51 && third === 100) return false;
  if (first === 203 && second === 0 && third === 113) return false;
  if (first >= 224) return false;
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

  if (groups.every((g) => g === 0)) return false;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return false;

  const isV4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
  const isNat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0);
  if (isV4Mapped || isNat64) {
    const v4 = `${groups[6] >>> 8}.${groups[6] & 0xff}.${groups[7] >>> 8}.${groups[7] & 0xff}`;
    return isPublicIpv4(v4);
  }

  if ((groups[0] & 0xfe00) === 0xfc00) return false;
  if ((groups[0] & 0xffc0) === 0xfe80) return false;
  if ((groups[0] & 0xff00) === 0xff00) return false;
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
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
    throw new TransportError(400, 'DNS_LOOKUP_FAILED', 'Could not resolve remote host');
  }

  if (!records || records.length === 0) {
    throw new TransportError(400, 'DNS_LOOKUP_FAILED', 'Remote host resolved to no addresses');
  }

  for (const rec of records) {
    if (!isPublicIp(rec.address)) {
      throw new TransportError(400, 'SSRF_BLOCKED', 'Remote host resolved to a restricted IP address');
    }
  }

  return records;
}

export function pinnedNodeFetch(
  url: URL,
  pinnedRecords: LookupRecord[],
  opts: { method: 'GET' | 'POST' | 'PUT'; headers?: Record<string, string>; body?: Buffer },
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
      const isNullBody =
        status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400);
      const body = isNullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      if (body === null) res.resume();
      try {
        resolve(new Response(body, { status, headers }));
      } catch (err) {
        res.resume();
        reject(err);
      }
    };

    const reqHeaders: Record<string, string> = {
      'User-Agent': 'image-optimizer-api/1.0',
      ...(opts.headers ?? {}),
    };
    if (opts.body !== undefined && reqHeaders['Content-Length'] === undefined && reqHeaders['content-length'] === undefined) {
      reqHeaders['Content-Length'] = String(opts.body.length);
    }

    const reqOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      method: opts.method,
      headers: reqHeaders,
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
      req.destroy(new TransportError(504, 'FETCH_TIMEOUT', 'Remote request timed out'));
    };

    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      signal.removeEventListener('abort', onAbort);
    });

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });

    if (opts.body !== undefined) {
      req.end(opts.body);
    } else {
      req.end();
    }
  });
}

async function readStreamCapped(
  res: Response,
  maxBytes: number,
  abortOnOverflow: boolean,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (abortOnOverflow) {
    const clHeader = res.headers.get('content-length');
    if (clHeader) {
      const declared = Number(clHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel();
        throw new TransportError(413, 'PAYLOAD_TOO_LARGE', `Remote payload exceeds max size of ${maxBytes} bytes`);
      }
    }
  }

  if (!res.body) {
    return { buffer: Buffer.alloc(0), truncated: false };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      if (total + value.byteLength > maxBytes) {
        if (abortOnOverflow) {
          await reader.cancel();
          throw new TransportError(413, 'PAYLOAD_TOO_LARGE', `Remote payload exceeds max size of ${maxBytes} bytes`);
        }
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return { buffer: Buffer.concat(chunks, total), truncated };
}

export async function requestPublicUrl(
  rawUrl: string,
  opts: PublicRequestOptions,
): Promise<PublicResponseResult> {
  const method = opts.method ?? 'GET';
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const allowRedirects = opts.allowRedirects ?? false;
  const maxRedirects = allowRedirects ? (opts.maxRedirects ?? 3) : 0;
  const abortOnOverflow = opts.abortOnOverflow ?? false;
  const lookupFn: LookupAllFn =
    opts.lookupFn ?? ((host, options) => dnsLookup(host, options));

  let currentUrl = rawUrl.trim();
  const signal = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new TransportError(400, 'INVALID_URL', 'Invalid URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new TransportError(400, 'INVALID_URL', 'Only http and https URLs are supported');
    }

    if (parsed.username || parsed.password) {
      throw new TransportError(400, 'INVALID_URL', 'Credentials inside URL are not allowed');
    }

    const pinned = await resolveAndValidateHost(parsed.hostname, lookupFn);

    let res: Response;
    try {
      if (opts.fetchFn) {
        const bodyInit = opts.body ? new Uint8Array(opts.body) : undefined;
        res = await opts.fetchFn(currentUrl, {
          method,
          headers: opts.headers,
          body: bodyInit,
          redirect: 'manual',
          signal,
        });
      } else {
        res = await pinnedNodeFetch(parsed, pinned, { method, headers: opts.headers, body: opts.body }, signal);
      }
    } catch (err) {
      if (err instanceof TransportError) throw err;
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new TransportError(504, 'FETCH_TIMEOUT', 'Remote request timed out');
      }
      throw new TransportError(502, 'FETCH_FAILED', 'Failed to communicate with remote host');
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      if (!allowRedirects) {
        throw new TransportError(
          502,
          'WEBHOOK_REDIRECT_BLOCKED',
          'Redirects are not allowed on custom endpoint uploads',
        );
      }
      const location = res.headers.get('location');
      if (!location) {
        throw new TransportError(502, 'FETCH_FAILED', 'Redirect response missing Location header');
      }
      if (hop === maxRedirects) {
        throw new TransportError(400, 'TOO_MANY_REDIRECTS', 'Too many HTTP redirects while fetching image');
      }
      try {
        currentUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new TransportError(502, 'FETCH_FAILED', 'Upstream returned malformed redirect Location');
      }
      continue;
    }

    let readResult: { buffer: Buffer; truncated: boolean };
    try {
      readResult = await readStreamCapped(res, opts.maxResponseBytes, abortOnOverflow);
    } catch (err) {
      if (err instanceof TransportError) throw err;
      if (err instanceof Error && err.name === 'TimeoutError') {
        throw new TransportError(504, 'FETCH_TIMEOUT', 'Remote request timed out');
      }
      throw new TransportError(502, 'FETCH_FAILED', 'Failed while reading remote response stream');
    }

    return {
      status: res.status,
      ok: res.ok,
      finalUrl: currentUrl,
      headers: res.headers,
      buffer: readResult.buffer,
      truncated: readResult.truncated,
    };
  }

  throw new TransportError(400, 'TOO_MANY_REDIRECTS', 'Too many HTTP redirects while fetching image');
}

export async function fetchRemoteImage(
  rawUrl: string,
  opts: FetchRemoteImageOptions,
): Promise<{ buffer: Buffer; finalUrl: string; contentType: string | null }> {
  const res = await requestPublicUrl(rawUrl, {
    method: 'GET',
    headers: { Accept: 'image/*,*/*;q=0.8' },
    maxResponseBytes: opts.maxBytes,
    abortOnOverflow: true,
    timeoutMs: opts.timeoutMs ?? 10_000,
    allowRedirects: true,
    maxRedirects: opts.maxRedirects ?? 3,
    lookupFn: opts.lookupFn,
    fetchFn: opts.fetchFn,
  });

  if (!res.ok) {
    throw new TransportError(502, 'UPSTREAM_ERROR', `Remote server returned HTTP ${res.status}`);
  }

  if (res.buffer.length === 0) {
    throw new TransportError(400, 'EMPTY_IMAGE', 'Remote URL returned an empty body');
  }

  return {
    buffer: res.buffer,
    finalUrl: res.finalUrl,
    contentType: res.headers.get('content-type'),
  };
}
