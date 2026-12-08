import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  fetchRemoteImage,
  isPublicIp,
  pinnedNodeFetch,
  requestPublicUrl,
  TransportError,
} from '../src/lib/fetch-image.js';

describe('isPublicIp', () => {
  it('blocks private, loopback, link-local, CGNAT, and mapped IPv6 addresses while allowing public IPs', () => {
    const blocked = [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.5',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
    ];
    for (const ip of blocked) {
      expect(isPublicIp(ip), `expected ${ip} to be blocked`).toBe(false);
    }

    expect(isPublicIp('8.8.8.8')).toBe(true);
    expect(isPublicIp('1.1.1.1')).toBe(true);
    expect(isPublicIp('2606:4700:4700::1111')).toBe(true);
  });
});

describe('fetchRemoteImage & requestPublicUrl', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  it('rejects non-http(s) schemes and embedded credentials', async () => {
    await expect(
      fetchRemoteImage('file:///etc/passwd', { maxBytes: 1024, lookupFn: publicLookup }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      fetchRemoteImage('https://user:pass@example.com/a.png', { maxBytes: 1024, lookupFn: publicLookup }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('blocks private DNS resolutions and redirects targeting private IPs or exceeding maxRedirects', async () => {
    await expect(
      fetchRemoteImage('https://internal.example/a.png', {
        maxBytes: 1024,
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'SSRF_BLOCKED' });

    const redirectToPrivateFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    );

    await expect(
      fetchRemoteImage('https://public.example/a.png', {
        maxBytes: 1024,
        lookupFn: async (host) => {
          if (host === '169.254.169.254') return [{ address: '169.254.169.254', family: 4 }];
          return [{ address: '93.184.216.34', family: 4 }];
        },
        fetchFn: redirectToPrivateFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'SSRF_BLOCKED' });

    const infiniteRedirectFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://public.example/next' },
      }),
    );

    await expect(
      fetchRemoteImage('https://public.example/start', {
        maxBytes: 1024,
        maxRedirects: 2,
        lookupFn: publicLookup,
        fetchFn: infiniteRedirectFetch as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(TransportError);
  });

  it('aborts chunked streams exceeding maxBytes without Content-Length and returns 413', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600));
        controller.enqueue(new Uint8Array(600));
        controller.close();
      },
    });
    const fetchFn = vi.fn(async () => new Response(stream, { status: 200 }));

    await expect(
      fetchRemoteImage('https://public.example/big.png', {
        maxBytes: 1000,
        lookupFn: publicLookup,
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
  });

  it('fetches direct URLs literally without tmpfiles /dl/ rewriting', async () => {
    const payload = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe('https://tmpfiles.org/1234/test.png');
      return new Response(payload, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    const result = await fetchRemoteImage('https://tmpfiles.org/1234/test.png', {
      maxBytes: 4096,
      lookupFn: publicLookup,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(result.buffer).toEqual(payload);
    expect(result.finalUrl).toBe('https://tmpfiles.org/1234/test.png');
    expect(result.contentType).toBe('image/png');
  });

  it('maps malformed redirect Location and mid-stream socket errors to TransportError instead of raw Error', async () => {
    const badRedirectFetch = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: 'http://[::invalid' } }),
    );
    await expect(
      fetchRemoteImage('https://public.example/a.png', {
        maxBytes: 1024,
        lookupFn: publicLookup,
        fetchFn: badRedirectFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'FETCH_FAILED' });

    const brokenStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.error(new Error('ECONNRESET'));
      },
    });
    const brokenFetch = vi.fn(async () => new Response(brokenStream, { status: 200 }));
    await expect(
      fetchRemoteImage('https://public.example/broken.png', {
        maxBytes: 1024,
        lookupFn: publicLookup,
        fetchFn: brokenFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'FETCH_FAILED' });
  });

  it('blocks 3xx redirects when allowRedirects is false and truncates oversized responses in requestPublicUrl', async () => {
    const redirectFetch = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: 'https://other.example/hook' } }),
    );
    await expect(
      requestPublicUrl('https://public.example/upload', {
        method: 'POST',
        body: Buffer.from('hello'),
        maxResponseBytes: 1024,
        allowRedirects: false,
        lookupFn: publicLookup,
        fetchFn: redirectFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'WEBHOOK_REDIRECT_BLOCKED' });

    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(Buffer.from('0123456789')));
        controller.enqueue(new Uint8Array(Buffer.from('abcdefghij')));
        controller.close();
      },
    });
    const postFetch = vi.fn(async () => new Response(bigStream, { status: 201 }));
    const res = await requestPublicUrl('https://public.example/upload', {
      method: 'POST',
      body: Buffer.from('img'),
      maxResponseBytes: 12,
      allowRedirects: false,
      lookupFn: publicLookup,
      fetchFn: postFetch as unknown as typeof fetch,
    });

    expect(res.status).toBe(201);
    expect(res.ok).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.buffer.length).toBe(12);
    expect(res.buffer.toString('utf8')).toBe('0123456789ab');
  });

  it('handles HTTP 204/205 null-body responses and pre-aborted signals in pinnedNodeFetch without crashing', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');

    try {
      const targetUrl = new URL(`http://127.0.0.1:${addr.port}/hook`);
      const controller = new AbortController();
      const res204 = await pinnedNodeFetch(
        targetUrl,
        [{ address: '127.0.0.1', family: 4 }],
        { method: 'PUT', body: Buffer.from('payload') },
        controller.signal,
      );
      expect(res204.status).toBe(204);
      expect(await res204.text()).toBe('');

      const preAborted = AbortSignal.abort();
      await expect(
        pinnedNodeFetch(
          targetUrl,
          [{ address: '127.0.0.1', family: 4 }],
          { method: 'POST', body: Buffer.from('payload') },
          preAborted,
        ),
      ).rejects.toMatchObject({ status: 504, code: 'FETCH_TIMEOUT' });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
