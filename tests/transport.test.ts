import { describe, expect, it, vi } from 'vitest';
import {
  fetchRemoteImage,
  isPublicIp,
  normalizeTmpfilesUrl,
  TransportError,
} from '../src/lib/fetch-image.js';
import { uploadToTmpfiles } from '../src/lib/tmpfiles.js';

describe('normalizeTmpfilesUrl', () => {
  it('rewrites tmpfiles share links to /dl/ and leaves direct or external URLs unchanged', () => {
    expect(normalizeTmpfilesUrl('https://tmpfiles.org/123456/photo.png')).toBe(
      'https://tmpfiles.org/dl/123456/photo.png',
    );
    expect(normalizeTmpfilesUrl('http://www.tmpfiles.org/99/pic.webp')).toBe(
      'https://tmpfiles.org/dl/99/pic.webp',
    );
    expect(normalizeTmpfilesUrl('https://tmpfiles.org/dl/123456/photo.png')).toBe(
      'https://tmpfiles.org/dl/123456/photo.png',
    );
    expect(normalizeTmpfilesUrl('https://example.com/123/photo.png')).toBe(
      'https://example.com/123/photo.png',
    );
  });
});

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

describe('fetchRemoteImage', () => {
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

  it('rewrites tmpfiles URL and returns fetched buffer on success', async () => {
    const payload = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toBe('https://tmpfiles.org/dl/1234/test.png');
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
    expect(result.finalUrl).toBe('https://tmpfiles.org/dl/1234/test.png');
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
});

describe('uploadToTmpfiles', () => {
  it('posts multipart form-data with clamped expire and returns url and directUrl', async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://tmpfiles.org/api/v1/upload');
      expect(init?.method).toBe('POST');
      const form = init?.body as FormData;
      expect(form.get('expire')).toBe('172800');
      const uploaded = form.get('file') as File;
      expect(uploaded.name).toBe('out.webp');
      return new Response(
        JSON.stringify({
          status: 'success',
          data: { url: 'https://tmpfiles.org/778899/out.webp' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const res = await uploadToTmpfiles(
      Buffer.from('webpdata'),
      'out.webp',
      'image/webp',
      999999,
      fetchFn as unknown as typeof fetch,
    );

    expect(res).toEqual({
      url: 'https://tmpfiles.org/778899/out.webp',
      directUrl: 'https://tmpfiles.org/dl/778899/out.webp',
      expiresInSeconds: 172800,
    });
  });
});
