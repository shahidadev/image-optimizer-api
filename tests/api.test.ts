import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { AppConfig } from '../src/lib/env.js';

const require = createRequire(import.meta.url);

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3000,
    apiKeys: ['valid-secret-key'],
    corsOrigins: ['https://allowed.internal'],
    challengeSecret: 'test-challenge-secret-at-least-32-chars',
    maxImageBytes: 2_000_000,
    demoMaxImageBytes: 200,
    maxInputPixels: 10_000_000,
    tmpfilesDefaultExpire: 3600,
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
  it('returns health status with configured limits', async () => {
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

  it('enforces CORS_ORIGINS strictly on preflight and API responses', async () => {
    const app = createApp({ config: makeTestConfig() });

    const okPreflight = await app.request('/api/v1/process', {
      method: 'OPTIONS',
      headers: { Origin: 'https://allowed.internal' },
    });
    expect(okPreflight.status).toBe(204);
    expect(okPreflight.headers.get('access-control-allow-origin')).toBe('https://allowed.internal');

    const badPreflight = await app.request('/api/v1/process', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    expect(badPreflight.headers.get('access-control-allow-origin')).toBeNull();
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
    expect(okRes.headers.get('access-control-allow-origin')).toBe('https://allowed.internal');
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

  it('supports url input and tmpfiles output end-to-end', async () => {
    const png = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 200, g: 50, b: 50 } },
    })
      .png()
      .toBuffer();

    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const target = String(input);
      if (target === 'https://tmpfiles.org/dl/100/in.png') {
        return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (target === 'https://tmpfiles.org/api/v1/upload') {
        return new Response(
          JSON.stringify({ status: 'success', data: { url: 'https://tmpfiles.org/200/out.avif' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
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
        url: 'https://tmpfiles.org/100/in.png',
        format: 'avif',
        output: 'tmpfiles',
        expireSeconds: 1200,
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      output: { type: string; url: string; directUrl: string; expiresInSeconds: number; format: string };
    };
    expect(body.output.type).toBe('tmpfiles');
    expect(body.output.format).toBe('avif');
    expect(body.output.url).toBe('https://tmpfiles.org/200/out.avif');
    expect(body.output.directUrl).toBe('https://tmpfiles.org/dl/200/out.avif');
    expect(body.output.expiresInSeconds).toBe(1200);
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
      const out = await decodeToSharp(Buffer.from('${jxlB64}', 'base64'), 100000);
      if (out.width !== 8 || out.height !== 8) process.exit(2);
    `]);
  });
});
