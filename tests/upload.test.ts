import { describe, expect, it, vi } from 'vitest';
import { IMGBB_MAX_BYTES, uploadToImgbb } from '../src/lib/imgbb.js';
import { uploadToWebhook } from '../src/lib/webhook.js';

describe('uploadToImgbb', () => {
  it('rejects buffers exceeding 32 MiB before uploading', async () => {
    const oversized = Buffer.alloc(IMGBB_MAX_BYTES + 1);
    const fetchFn = vi.fn();
    await expect(
      uploadToImgbb({
        buffer: oversized,
        filename: 'big.png',
        name: 'big',
        mimeType: 'image/png',
        apiKey: 'secret-imgbb-key',
        fetchFn: fetchFn as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('posts multipart form-data to api.imgbb.com and returns official JSON verbatim', async () => {
    const officialPayload = {
      data: {
        id: '2ndCYJK',
        title: 'hero-banner',
        url_viewer: 'https://ibb.co/2ndCYJK',
        url: 'https://i.ibb.co/w04Prt6/hero-banner.webp',
        display_url: 'https://i.ibb.co/98W13PY/hero-banner.webp',
        width: '800',
        height: '600',
        size: '4200',
        time: '1552042565',
        expiration: '600',
        image: {
          filename: 'hero-banner.webp',
          name: 'hero-banner',
          mime: 'image/webp',
          extension: 'webp',
          url: 'https://i.ibb.co/w04Prt6/hero-banner.webp',
        },
        thumb: {
          filename: 'hero-banner.webp',
          name: 'hero-banner',
          mime: 'image/webp',
          extension: 'webp',
          url: 'https://i.ibb.co/2ndCYJK/hero-banner.webp',
        },
        medium: {
          filename: 'hero-banner.webp',
          name: 'hero-banner',
          mime: 'image/webp',
          extension: 'webp',
          url: 'https://i.ibb.co/98W13PY/hero-banner.webp',
        },
        delete_url: 'https://ibb.co/2ndCYJK/delete',
      },
      success: true,
      status: 200,
    };

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://api.imgbb.com/1/upload');
      expect(init?.method).toBe('POST');
      const form = init?.body as FormData;
      expect(form.get('key')).toBe('my-secret-key');
      expect(form.get('name')).toBe('hero-banner');
      expect(form.get('expiration')).toBe('600');
      const file = form.get('image') as File;
      expect(file.name).toBe('hero-banner.webp');
      return new Response(JSON.stringify(officialPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await uploadToImgbb({
      buffer: Buffer.from('webpdata'),
      filename: 'hero-banner.webp',
      name: 'hero-banner',
      mimeType: 'image/webp',
      apiKey: 'my-secret-key',
      expiration: 600,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(res).toEqual(officialPayload);
  });

  it('redacts apiKey from upstream error responses', async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          status_code: 400,
          error: { message: 'Invalid key my-super-secret-key-999' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    );

    let caught: Error | undefined;
    try {
      await uploadToImgbb({
        buffer: Buffer.from('img'),
        filename: 'a.webp',
        name: 'a',
        mimeType: 'image/webp',
        apiKey: 'my-super-secret-key-999',
        fetchFn: fetchFn as unknown as typeof fetch,
      });
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeDefined();
    expect(caught?.message).not.toContain('my-super-secret-key-999');

    const timeoutErr = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    await expect(
      uploadToImgbb({
        buffer: Buffer.from('img'),
        filename: 'a.webp',
        name: 'a',
        mimeType: 'image/webp',
        apiKey: 'secret-key',
        fetchFn: vi.fn(async () => {
          throw timeoutErr;
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 504, code: 'FETCH_TIMEOUT' });

    await expect(
      uploadToImgbb({
        buffer: Buffer.from('img'),
        filename: 'a.webp',
        name: 'a',
        mimeType: 'image/webp',
        apiKey: 'secret-key',
        fetchFn: vi.fn(async () => new Response('gateway down', { status: 502 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'IMGBB_UPLOAD_FAILED' });

    for (const neverExp of [0, null] as const) {
      const neverFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const form = init?.body as FormData;
        expect(form.has('expiration')).toBe(false);
        return new Response(
          JSON.stringify({ data: { id: 'perm', expiration: '0' }, success: true, status: 200 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      const res = await uploadToImgbb({
        buffer: Buffer.from('img'),
        filename: 'perm.webp',
        name: 'perm',
        mimeType: 'image/webp',
        apiKey: 'secret-key',
        expiration: neverExp,
        fetchFn: neverFetch as unknown as typeof fetch,
      });
      expect(res.success).toBe(true);
    }
  });
});

describe('uploadToWebhook', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const sampleImage = {
    buffer: Buffer.from('imgbytes'),
    filename: 'logo.webp',
    name: 'logo',
    format: 'webp',
    mimeType: 'image/webp',
    width: 100,
    height: 100,
  };

  it('sends multipart POST with custom headers, cookie, and extraFields', async () => {
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://hooks.example.com/upload');
      expect(init?.method).toBe('POST');
      const headers = init?.headers as Record<string, string>;
      expect(headers['content-type'] || headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
      expect(headers['x-custom-auth']).toBe('token-1');
      expect(headers['Cookie']).toBe('session=abc');
      const rawBody = Buffer.from(init?.body as Uint8Array).toString('utf8');
      expect(rawBody).toContain('name="avatar"');
      expect(rawBody).toContain('filename="logo.webp"');
      expect(rawBody).toContain('name="folder"');
      expect(rawBody).toContain('avatars');
      return new Response(JSON.stringify({ saved: true, id: 42 }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    });

    const out = await uploadToWebhook({
      target: {
        url: 'https://hooks.example.com/upload',
        fileFieldName: 'avatar',
        extraFields: { folder: 'avatars' },
        headers: { 'x-custom-auth': 'token-1' },
        cookie: 'session=abc',
      },
      image: sampleImage,
      lookupFn: publicLookup,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(out.status).toBe(201);
    expect(out.payloadFormat).toBe('multipart');
    expect(out.body).toEqual({ saved: true, id: 42 });
  });

  it('supports binary (default PUT) and json payloads', async () => {
    const binFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('PUT');
      const headers = init?.headers as Record<string, string>;
      expect(headers['Content-Type']).toBe('image/webp');
      expect(headers['X-Image-Filename']).toBe('logo.webp');
      expect(Buffer.from(init?.body as Uint8Array).toString('utf8')).toBe('imgbytes');
      return new Response('uploaded', { status: 200 });
    });

    const binOut = await uploadToWebhook({
      target: { url: 'https://cdn.example.com/put', payloadFormat: 'binary' },
      image: sampleImage,
      lookupFn: publicLookup,
      fetchFn: binFetch as unknown as typeof fetch,
    });
    expect(binOut.method).toBe('PUT');
    expect(binOut.body).toBe('uploaded');

    const jsonFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      const parsed = JSON.parse(Buffer.from(init?.body as Uint8Array).toString('utf8'));
      expect(parsed.filename).toBe('logo.webp');
      expect(parsed.base64).toBe(Buffer.from('imgbytes').toString('base64'));
      expect(parsed.tag).toBe('v1');
      return new Response(JSON.stringify({ ok: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const jsonOut = await uploadToWebhook({
      target: {
        url: 'https://api.example.com/json',
        payloadFormat: 'json',
        extraFields: { tag: 'v1', filename: 'should-not-overwrite' },
      },
      image: sampleImage,
      lookupFn: publicLookup,
      fetchFn: jsonFetch as unknown as typeof fetch,
    });
    expect(jsonOut.body).toEqual({ ok: 1 });
  });

  it('rejects CRLF headers, forbidden headers, SSRF private IPs, redirects, and surfaces upstream 4xx as 502', async () => {
    await expect(
      uploadToWebhook({
        target: {
          url: 'https://hooks.example.com/up',
          cookie: 'sid=1\r\nEvil: true',
        },
        image: sampleImage,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_HEADER' });

    await expect(
      uploadToWebhook({
        target: {
          url: 'https://hooks.example.com/up',
          headers: { 'x-bad': 'val\u0007bell' },
        },
        image: sampleImage,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_HEADER' });

    const mergedCookieFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers['Cookie']).toBe('a=1; b=2; c=3');
      expect(headers['cookie']).toBeUndefined();
      return new Response(null, { status: 204 });
    });
    const out204 = await uploadToWebhook({
      target: {
        url: 'https://hooks.example.com/up',
        headers: { cookie: 'a=1', Cookie: 'b=2' },
        cookie: 'c=3',
      },
      image: sampleImage,
      lookupFn: publicLookup,
      fetchFn: mergedCookieFetch as unknown as typeof fetch,
    });
    expect(out204.status).toBe(204);

    await expect(
      uploadToWebhook({
        target: {
          url: 'https://hooks.example.com/up',
          headers: { 'x-bad': 'val\r\nInjected: yes' },
        },
        image: sampleImage,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      uploadToWebhook({
        target: {
          url: 'https://hooks.example.com/up',
          headers: { Host: 'evil.internal' },
        },
        image: sampleImage,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      uploadToWebhook({
        target: {
          url: 'https://hooks.example.com/up',
          payloadFormat: 'multipart',
          headers: { 'Content-Type': 'application/json' },
        },
        image: sampleImage,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      uploadToWebhook({
        target: { url: 'http://127.0.0.1/hook' },
        image: sampleImage,
        lookupFn: publicLookup,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'SSRF_BLOCKED' });

    const redirectFetch = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
    );
    await expect(
      uploadToWebhook({
        target: { url: 'https://hooks.example.com/up' },
        image: sampleImage,
        lookupFn: publicLookup,
        fetchFn: redirectFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'WEBHOOK_REDIRECT_BLOCKED' });

    const errFetch = vi.fn(async () =>
      new Response(JSON.stringify({ reason: 'bad cookie' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(
      uploadToWebhook({
        target: { url: 'https://hooks.example.com/up' },
        image: sampleImage,
        lookupFn: publicLookup,
        fetchFn: errFetch as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'WEBHOOK_UPSTREAM_ERROR',
      details: { targetStatus: 403, targetBody: { reason: 'bad cookie' } },
    });
  });
});
