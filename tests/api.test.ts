import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/hono-app.js';
import type { AppConfig } from '../src/lib/env.js';
import { createStandaloneServer } from '../src/local-server.js';

const require = createRequire(import.meta.url);

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3000,
    apiKeys: ['valid-secret-key'],
    challengeSecret: 'test-challenge-secret-at-least-32-chars',
    maxImageBytes: 2_000_000,
    demoMaxImageBytes: 200,
    maxInputPixels: 10_000_000,
    imgbbApiKey: 'test-imgbb-key',
    ...overrides,
  };
}

function solveSvg(svgDataUri: string): string {
  const svg = Buffer.from(svgDataUri.split(',')[1], 'base64').toString('utf8');
  const text = svg.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const match = text.match(/(\d+)\s*([+-])\s*(\d+)/)!;
  return String(match[2] === '+' ? Number(match[1]) + Number(match[3]) : Number(match[1]) - Number(match[3]));
}

describe('HTTP API', () => {
  it('returns health status and serves playground, docs, styles, and app.js directly via Hono app', async () => {
    const app = createApp({ config: makeTestConfig() });
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      limits: {
        maxImageBytes: 2_000_000,
        demoMaxImageBytes: 200,
        maxInputPixels: 10_000_000,
      },
    });

    const home = await app.request('/');
    expect(home.status).toBe(200);
    expect(home.headers.get('content-type')).toContain('text/html');
    expect(await home.text()).toContain('Image Optimizer API');

    const docs = await app.request('/docs');
    expect(docs.status).toBe(200);
    expect(docs.headers.get('content-type')).toContain('text/html');
    expect(await docs.text()).toContain('/api/v1/process');

    const js = await app.request('/app.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('javascript');

    const css = await app.request('/styles.css');
    expect(css.status).toBe(200);
    expect(css.headers.get('content-type')).toContain('text/css');

    const apiHealth = await app.request('/api/health');
    expect(apiHealth.status).toBe(200);
    expect((await apiHealth.json()).ok).toBe(true);

    for (const apiIndexPath of ['/api', '/api/', '/api/v1', '/api/v1/']) {
      const idxRes = await app.request(apiIndexPath);
      expect(idxRes.status).toBe(200);
      const idxJson = (await idxRes.json()) as { ok: boolean; endpoints: { process: string } };
      expect(idxJson.ok).toBe(true);
      expect(idxJson.endpoints.process).toBe('POST /api/v1/process');
    }

    const unknownApi = await app.request('/api/unknown-route');
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.headers.get('access-control-allow-origin')).toBe('*');
    const unknownJson = (await unknownApi.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(unknownJson.ok).toBe(false);
    expect(unknownJson.error.code).toBe('NOT_FOUND');
    expect(unknownJson.error.message).toContain('/api/v1/process');

    const postRoot = await app.request('/', { method: 'POST', body: '{}' });
    expect(postRoot.status).toBe(404);
    expect(postRoot.headers.get('access-control-allow-origin')).toBe('*');
    const postRootJson = (await postRoot.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(postRootJson.error.code).toBe('NOT_FOUND');
    expect(postRootJson.error.message).toContain('/api/v1/process');
  });

  it('rejects missing/invalid API key with 401 and empty API_KEYS config with 503', async () => {
    const app = createApp({ config: makeTestConfig() });
    const noKey = await app.request('/api/v1/process', { method: 'POST', body: '{}' });
    expect(noKey.status).toBe(401);

    const badKey = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'nope', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(badKey.status).toBe(401);

    const unconfigured = createApp({ config: makeTestConfig({ apiKeys: [] }) });
    const res503 = await unconfigured.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'anything', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res503.status).toBe(503);
  });

  it('allows unrestricted wildcard CORS across preflights, routes, and error responses from any origin', async () => {
    const app = createApp({ config: makeTestConfig() });

    for (const path of ['/api/v1/process', '/api/demo/process', '/health', '/api']) {
      const preflight = await app.request(path, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://web.postman.co',
          'Access-Control-Request-Headers': 'x-api-key, authorization, content-type, postman-token',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
      expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
      expect(preflight.headers.get('access-control-allow-headers')).toContain('postman-token');
    }

    const errRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { Origin: 'https://random-client.example' },
      body: '{}',
    });
    expect(errRes.status).toBe(401);
    expect(errRes.headers.get('access-control-allow-origin')).toBe('*');

    const healthRes = await app.request('/health', {
      headers: { Origin: 'https://random-client.example' },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('validates mutually exclusive inputs/resize, rejects oversized Content-Length, and processes base64', async () => {
    const app = createApp({ config: makeTestConfig() });
    const png = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    const bothInputs = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({ base64: png.toString('base64'), url: 'https://example.com/a.png' }),
    });
    expect(bothInputs.status).toBe(400);

    const bothResize = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: png.toString('base64'),
        resize: { scalePercent: 50, width: 100 },
      }),
    });
    expect(bothResize.status).toBe(400);

    const badBase64 = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({ base64: '!!!not-base64!!!' }),
    });
    expect(badBase64.status).toBe(400);

    const tooBig = await app.request('/api/v1/process', {
      method: 'POST',
      headers: {
        'x-api-key': 'valid-secret-key',
        'content-type': 'application/json',
        'content-length': '99999999',
      },
      body: JSON.stringify({ base64: png.toString('base64') }),
    });
    expect(tooBig.status).toBe(413);

    const okRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer valid-secret-key',
        'content-type': 'application/json',
        Origin: 'https://allowed.internal',
      },
      body: JSON.stringify({
        base64: `data:image/png;base64,${png.toString('base64')}`,
        format: 'webp',
        resize: { scalePercent: 50 },
      }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('access-control-allow-origin')).toBe('*');
    const json = (await okRes.json()) as {
      ok: boolean;
      output: { type: string; format: string; width: number; height: number; base64: string; dataUri?: string };
    };
    expect(json.ok).toBe(true);
    expect(json.output.type).toBe('base64');
    expect(json.output.format).toBe('webp');
    expect(json.output.width).toBe(16);
    expect(json.output.height).toBe(16);
    expect(json.output.base64.length).toBeGreaterThan(0);
    expect(json.output.dataUri).toBeUndefined();
  });

  it('supports direct url input (no /dl/ rewrite) and imgbb output returning official imgbb payload verbatim', async () => {
    const png = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 200, g: 50, b: 50 } },
    })
      .png()
      .toBuffer();

    const officialImgbb = {
      data: {
        id: 'abc123',
        title: 'banner',
        url_viewer: 'https://ibb.co/abc123',
        url: 'https://i.ibb.co/xyz/banner.avif',
        display_url: 'https://i.ibb.co/disp/banner.avif',
        width: '24',
        height: '24',
        size: '500',
        time: '1700000000',
        expiration: '1200',
        image: { filename: 'banner.avif', name: 'banner', mime: 'image/avif', extension: 'avif', url: 'https://i.ibb.co/xyz/banner.avif' },
        thumb: { filename: 'banner.avif', name: 'banner', mime: 'image/avif', extension: 'avif', url: 'https://i.ibb.co/t/banner.avif' },
        medium: { filename: 'banner.avif', name: 'banner', mime: 'image/avif', extension: 'avif', url: 'https://i.ibb.co/m/banner.avif' },
        delete_url: 'https://ibb.co/abc123/del',
      },
      success: true,
      status: 200,
    };

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      if (target === 'https://cdn.example.com/100/in.png') {
        return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (target === 'https://api.imgbb.com/1/upload') {
        const form = init?.body as FormData;
        expect(form.get('key')).toBe('test-imgbb-key');
        expect(form.get('name')).toBe('banner');
        expect(form.get('expiration')).toBe('1200');
        return new Response(JSON.stringify(officialImgbb), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    });

    const app = createApp({
      config: makeTestConfig(),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const res = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://cdn.example.com/100/in.png',
        name: '../banner.png',
        format: 'avif',
        output: 'imgbb',
        imgbb: { expiration: 1200 },
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      output: {
        type: string;
        name: string;
        filename: string;
        url: string;
        displayUrl: string;
        viewerUrl: string;
        deleteUrl: string;
        imgbb: typeof officialImgbb;
      };
    };
    expect(body.output.type).toBe('imgbb');
    expect(body.output.name).toBe('banner');
    expect(body.output.filename).toBe('banner.avif');
    expect(body.output.url).toBe('https://i.ibb.co/xyz/banner.avif');
    expect(body.output.imgbb).toEqual(officialImgbb);

    const neverCalledFetch = vi.fn();
    const noKeyApp = createApp({
      config: makeTestConfig({ imgbbApiKey: undefined }),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: neverCalledFetch as unknown as typeof fetch,
    });
    const res503Url = await noKeyApp.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://cdn.example.com/100/in.png', output: 'imgbb' }),
    });
    expect(res503Url.status).toBe(503);
    const errUrl = (await res503Url.json()) as { error: { code: string } };
    expect(errUrl.error.code).toBe('IMGBB_NOT_CONFIGURED');
    expect(neverCalledFetch).not.toHaveBeenCalled();

    const res503BadInput = await noKeyApp.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({ base64: '!!!invalid-base64!!!', output: 'imgbb' }),
    });
    expect(res503BadInput.status).toBe(503);

    const noKeyChal = (await (await noKeyApp.request('/api/demo/challenge')).json()) as {
      imgbbServerConfigured: boolean;
    };
    expect(noKeyChal.imgbbServerConfigured).toBe(false);
  });

  it('supports webhook uploads, ico/jxl outputs, name sanitization, and full /api/demo/process parity', async () => {
    const png = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 10, g: 160, b: 90, alpha: 0.5 } },
    })
      .png()
      .toBuffer();

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const target = String(input);
      if (target === 'https://hooks.example.com/upload') {
        const headers = init?.headers as Record<string, string>;
        expect(headers['Cookie']).toBe('sid=demo123');
        expect(headers['x-token']).toBe('abc');
        return new Response(JSON.stringify({ received: true }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (target === 'https://api.imgbb.com/1/upload') {
        return new Response(
          JSON.stringify({
            data: { id: 'd1', url: 'https://i.ibb.co/d1/icon.ico', display_url: 'https://i.ibb.co/d1/icon.ico', url_viewer: 'https://ibb.co/d1', delete_url: 'https://ibb.co/d1/del' },
            success: true,
            status: 200,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${target}`);
    });

    const app = createApp({
      config: makeTestConfig({ demoMaxImageBytes: 50_000 }),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const missingWebhook = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({ base64: png.toString('base64'), output: 'webhook' }),
    });
    expect(missingWebhook.status).toBe(400);

    const whRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: png.toString('base64'),
        name: '../hero banner.png',
        format: 'jxl',
        output: 'webhook',
        webhook: {
          url: 'https://hooks.example.com/upload',
          headers: { 'x-token': 'abc' },
          cookie: 'sid=demo123',
        },
      }),
    });
    expect(whRes.status).toBe(200);
    const whJson = (await whRes.json()) as {
      output: { type: string; name: string; filename: string; format: string; webhook: { status: number; body: unknown } };
    };
    expect(whJson.output.type).toBe('webhook');
    expect(whJson.output.name).toBe('hero-banner');
    expect(whJson.output.filename).toBe('hero-banner.jxl');
    expect(whJson.output.webhook.status).toBe(201);
    expect(whJson.output.webhook.body).toEqual({ received: true });

    // Demo parity for ico + imgbb
    const ch = (await (await app.request('/api/demo/challenge')).json()) as { token: string; svgDataUri: string };
    const demoIcoImgbb = await app.request('/api/demo/process', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: png.toString('base64'),
        name: 'site-favicon',
        format: 'ico',
        options: { icoSizes: [16, 32] },
        output: 'imgbb',
        challenge: { token: ch.token, answer: solveSvg(ch.svgDataUri), honeypot: '' },
      }),
    });
    expect(demoIcoImgbb.status).toBe(200);
    const demoBody = (await demoIcoImgbb.json()) as { output: { format: string; filename: string; type: string } };
    expect(demoBody.output.format).toBe('ico');
    expect(demoBody.output.filename).toBe('site-favicon.ico');
    expect(demoBody.output.type).toBe('imgbb');
  });

  it('protects /api/demo/process with challenge, blocks replay/wrong answer, and enforces demoMaxImageBytes', async () => {
    const app = createApp({ config: makeTestConfig({ demoMaxImageBytes: 250 }) });

    const smallPng = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();

    const ch1Res = await app.request('/api/demo/challenge');
    expect(ch1Res.status).toBe(200);
    const ch1 = (await ch1Res.json()) as { token: string; svgDataUri: string };
    const ans1 = solveSvg(ch1.svgDataUri);

    const badAnsRes = await app.request('/api/demo/process', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: smallPng.toString('base64'),
        challenge: { token: ch1.token, answer: '99999', honeypot: '' },
      }),
    });
    expect(badAnsRes.status).toBe(403);

    const okDemoRes = await app.request('/api/demo/process', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: smallPng.toString('base64'),
        format: 'webp',
        challenge: { token: ch1.token, answer: ans1, honeypot: '' },
      }),
    });
    expect(okDemoRes.status).toBe(200);

    const replayRes = await app.request('/api/demo/process', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: smallPng.toString('base64'),
        challenge: { token: ch1.token, answer: ans1, honeypot: '' },
      }),
    });
    expect(replayRes.status).toBe(403);

    const bigPng = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 100, g: 150, b: 200 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    const ch2 = (await (await app.request('/api/demo/challenge')).json()) as {
      token: string;
      svgDataUri: string;
    };
    const overDemoLimit = await app.request('/api/demo/process', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: bigPng.toString('base64'),
        challenge: { token: ch2.token, answer: solveSvg(ch2.svgDataUri), honeypot: '' },
      }),
    });
    expect(overDemoLimit.status).toBe(413);
  });

  it('accepts octet-stream data URIs, rejects chunked oversized bodies without Content-Length, returns 422 on truncated images & 400 on invalid background, and decodes JXL in compiled dist Node ESM', async () => {
    const app = createApp({ config: makeTestConfig({ maxImageBytes: 20_000 }) });
    const png = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    // Browser-emitted data:application/octet-stream;base64,... must work
    const octetRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: `data:application/octet-stream;base64,${png.toString('base64')}`,
        format: 'webp',
      }),
    });
    expect(octetRes.status).toBe(200);

    // Non-image data URI payload must fail cleanly with 400 UNSUPPORTED_FORMAT
    const htmlRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: `data:text/html;base64,${Buffer.from('<html>hi</html>').toString('base64')}`,
      }),
    });
    expect(htmlRes.status).toBe(400);

    // Truncated PNG must return 422 instead of 500
    const truncRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({ base64: png.subarray(0, Math.floor(png.length / 2)).toString('base64') }),
    });
    expect(truncRes.status).toBe(422);

    // Invalid background color must fail with 400 instead of 500
    const badBgRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: png.toString('base64'),
        format: 'jpeg',
        options: { background: 'not-a-color' },
      }),
    });
    expect(badBgRes.status).toBe(400);

    // Chunked body without Content-Length exceeding maxJsonBytes must return 413
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode('a'.repeat(10_000));
        for (let i = 0; i < 12; i++) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const chunkedReq = new Request('http://localhost/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: chunkedStream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    const chunkedRes = await app.request(chunkedReq);
    expect(chunkedRes.status).toBe(413);

    // Compiled dist Node ESM check for JXL decoding
    const encodeMod = (await import('@jsquash/jxl/encode')) as unknown as {
      init: (mod?: unknown) => Promise<unknown>;
      default: (data: { data: Uint8ClampedArray; width: number; height: number }) => Promise<ArrayBuffer>;
    };
    const encWasm = await WebAssembly.compile(
      readFileSync(require.resolve('@jsquash/jxl/codec/enc/jxl_enc.wasm')),
    );
    await encodeMod.init(encWasm);
    const jxlB64 = Buffer.from(
      await encodeMod.default({
        data: new Uint8ClampedArray(8 * 8 * 4).fill(200),
        width: 8,
        height: 8,
      }),
    ).toString('base64');

    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { decodeToSharp } from './dist/lib/decode.js';
      import { processImageBuffer } from './dist/lib/pipeline.js';
      const out = await decodeToSharp(Buffer.from('${jxlB64}', 'base64'), 100000);
      if (out.width !== 8 || out.height !== 8) process.exit(2);
      const jxlOut = await processImageBuffer(Buffer.from('${png.toString('base64')}', 'base64'), { format: 'jxl' }, 100000);
      const icoOut = await processImageBuffer(Buffer.from('${png.toString('base64')}', 'base64'), { format: 'ico', options: { icoSizes: [16] } }, 100000);
      if (jxlOut.outputFormat !== 'jxl' || icoOut.outputFormat !== 'ico') process.exit(3);
    `]);
  });

  it('handles trailing slash /api/v1/process/, returns 405 Method Not Allowed on GET, and allows caller imgbb.apiKey when server IMGBB_API_KEY is unset', async () => {
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      expect(form.get('key')).toBe('caller-personal-imgbb-key');
      return new Response(
        JSON.stringify({
          data: {
            id: 'abc123',
            url: 'https://i.ibb.co/abc123/test.webp',
            display_url: 'https://i.ibb.co/abc123/test.webp',
            url_viewer: 'https://ibb.co/abc123',
            delete_url: 'https://ibb.co/abc123/del',
          },
          success: true,
          status: 200,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const app = createApp({
      config: makeTestConfig({ imgbbApiKey: undefined }),
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const getRes = await app.request('/api/v1/process', { method: 'GET' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toContain('POST');
    const getBody = (await getRes.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(getBody.ok).toBe(false);
    expect(getBody.error.code).toBe('METHOD_NOT_ALLOWED');
    expect(getBody.error.message).toContain('POST /api/v1/process');

    const png = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 120, b: 220 } },
    })
      .png()
      .toBuffer();

    const slashRes = await app.request('/api/v1/process/', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body: JSON.stringify({
        base64: png.toString('base64'),
        format: 'webp',
        output: 'imgbb',
        imgbb: { apiKey: 'caller-personal-imgbb-key' },
      }),
    });
    expect(slashRes.status).toBe(200);
    const slashJson = (await slashRes.json()) as {
      ok: boolean;
      output: { type: string; url: string };
    };
    expect(slashJson.ok).toBe(true);
    expect(slashJson.output.type).toBe('imgbb');
    expect(slashJson.output.url).toBe('https://i.ibb.co/abc123/test.webp');
  });

  it('supports imgBB never-expire overrides (0, null, "never"), forgiving Postman inputs (multipart form-data, jpg alias, base64url, BOM, empty optional strings), and non-blank standalone 400 JSON errors', async () => {
    const png = await sharp({
      create: { width: 20, height: 20, channels: 3, background: { r: 40, g: 160, b: 210 } },
    })
      .png()
      .toBuffer();

    const imgbbFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      expect(form.has('expiration')).toBe(false);
      return new Response(
        JSON.stringify({
          data: {
            id: 'perm1',
            url: 'https://i.ibb.co/perm1/out.webp',
            display_url: 'https://i.ibb.co/perm1/out.webp',
            url_viewer: 'https://ibb.co/perm1',
            delete_url: 'https://ibb.co/perm1/del',
            expiration: '0',
          },
          success: true,
          status: 200,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const app = createApp({
      config: makeTestConfig({ imgbbDefaultExpiration: 3600 }),
      fetchFn: imgbbFetch as unknown as typeof fetch,
    });

    for (const expOverride of [0, null, 'never']) {
      const res = await app.request('/api/v1/process', {
        method: 'POST',
        headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
        body: JSON.stringify({
          base64: png.toString('base64'),
          format: 'webp',
          output: 'imgbb',
          imgbb: { expiration: expOverride },
        }),
      });
      expect(res.status).toBe(200);
    }

    // UTF-8 BOM + format 'jpg' alias + empty optional strings + base64url
    const b64Url = png.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const bomAliasRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
      body:
        '\uFEFF' +
        JSON.stringify({
          base64: b64Url,
          url: '',
          name: '',
          format: 'jpg',
          output: 'base64',
        }),
    });
    expect(bomAliasRes.status).toBe(200);
    const bomJson = (await bomAliasRes.json()) as { output: { format: string; name: string } };
    expect(bomJson.output.format).toBe('jpeg');
    expect(bomJson.output.name).toBe('processed');

    // Postman multipart/form-data file upload
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'photo.png');
    form.append('format', 'webp');
    form.append('name', 'postman-file');
    form.append('output', 'imgbb');
    form.append('imgbb', JSON.stringify({ expiration: 0 }));
    const mpRes = await app.request('/api/v1/process', {
      method: 'POST',
      headers: { 'x-api-key': 'valid-secret-key' },
      body: form,
    });
    expect(mpRes.status).toBe(200);
    const mpJson = (await mpRes.json()) as { output: { filename: string; type: string } };
    expect(mpJson.output.filename).toBe('postman-file.webp');
    expect(mpJson.output.type).toBe('imgbb');

    // Standalone HTTP server never returns blank 400 bodies on parser or RequestError paths
    const server = createStandaloneServer(makeTestConfig());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');

    const sendRaw = (payload: string) =>
      new Promise<string>((resolve) => {
        const sock = net.connect(addr.port, '127.0.0.1', () => sock.write(payload));
        let out = '';
        sock.on('data', (d) => {
          out += d.toString('utf8');
        });
        sock.on('end', () => resolve(out));
        setTimeout(() => {
          sock.destroy();
          resolve(out);
        }, 500);
      });

    try {
      const backslashRaw = await sendRaw(
        'POST /api/v1/process\\ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      );
      expect(backslashRaw).toContain('400 Bad Request');
      expect(backslashRaw).toContain('"code":"BAD_REQUEST"');
      expect(backslashRaw.toLowerCase()).toContain('access-control-allow-origin: *');

      const badHeaderRaw = await sendRaw(
        'POST /api/v1/process HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Bad : oops\r\nContent-Length: 2\r\n\r\n{}',
      );
      expect(badHeaderRaw).toContain('400 Bad Request');
      expect(badHeaderRaw).toContain('"code":"HTTP_PARSE_ERROR"');
      expect(badHeaderRaw.toLowerCase()).toContain('access-control-allow-origin: *');

      const postRootRes = await fetch(`http://127.0.0.1:${addr.port}/`, {
        method: 'POST',
        headers: { Origin: 'https://any.example' },
        body: '{}',
      });
      expect(postRootRes.status).toBe(404);
      expect(postRootRes.headers.get('access-control-allow-origin')).toBe('*');
      const postRootJson = (await postRootRes.json()) as { ok: boolean; error: { code: string } };
      expect(postRootJson.error.code).toBe('NOT_FOUND');

      // Top-level quality & targetSizeKb shorthands in JSON and multipart/form-data
      const shorthandRes = await app.request('/api/v1/process', {
        method: 'POST',
        headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
        body: JSON.stringify({
          base64: png.toString('base64'),
          format: 'jpeg',
          mode: 'auto',
          quality: 68,
          targetSizeKb: 250,
        }),
      });
      expect(shorthandRes.status).toBe(200);
      const shorthandJson = (await shorthandRes.json()) as {
        applied: { targetSizeReached?: boolean; params: { quality?: number } };
      };
      expect(shorthandJson.applied.targetSizeReached).toBe(true);
      expect(shorthandJson.applied.params.quality).toBe(68);

      const mpQualityForm = new FormData();
      mpQualityForm.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'q.png');
      mpQualityForm.append('format', 'webp');
      mpQualityForm.append('quality', '55');
      mpQualityForm.append('targetSizeKb', '100');
      const mpQRes = await app.request('/api/v1/process', {
        method: 'POST',
        headers: { 'x-api-key': 'valid-secret-key' },
        body: mpQualityForm,
      });
      expect(mpQRes.status).toBe(200);
      const mpQJson = (await mpQRes.json()) as {
        applied: { params: { quality?: number } };
      };
      expect(mpQJson.applied.params.quality).toBe(55);

      const conflictRes = await app.request('/api/v1/process', {
        method: 'POST',
        headers: { 'x-api-key': 'valid-secret-key', 'content-type': 'application/json' },
        body: JSON.stringify({
          base64: png.toString('base64'),
          quality: 60,
          options: { quality: 80 },
        }),
      });
      expect(conflictRes.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
