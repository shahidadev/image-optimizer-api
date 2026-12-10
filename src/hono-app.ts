import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  extractBearerOrHeaderKey,
  HumanChallengeService,
  verifyApiKey,
} from './lib/auth.js';
import { DecodeError } from './lib/decode.js';
import { loadEnv, type AppConfig } from './lib/env.js';
import { fetchRemoteImage, TransportError, type LookupAllFn } from './lib/fetch-image.js';
import { uploadToImgbb } from './lib/imgbb.js';
import { processImageBuffer } from './lib/pipeline.js';
import { uploadToWebhook } from './lib/webhook.js';
import { DemoProcessSchema, ProcessInputSchema, type ProcessPayload } from './schemas.js';

export interface CreateAppDeps {
  app?: Hono;
  config?: AppConfig;
  challengeService?: HumanChallengeService;
  fetchFn?: typeof fetch;
  lookupFn?: LookupAllFn;
}

class ApiHttpError extends Error {
  constructor(
    public readonly status: ContentfulStatusCode,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

function getClientIp(c: Context): string {
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return forwarded || 'unknown';
}

function decodeBase64Input(raw: string, maxBytes: number): Buffer {
  let payload = raw.trim();
  if (payload.startsWith('data:')) {
    const match = payload.match(
      /^data:(?:[a-z0-9.+_-]+\/[a-z0-9.+_-]+)?(?:;[a-z0-9.+-]+=[^;,]+)*;base64,([\s\S]+)$/i,
    );
    if (!match) {
      throw new ApiHttpError(400, 'INVALID_BASE64', 'Data URI must be base64-encoded');
    }
    payload = match[1];
  }

  let cleaned = payload.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const rem = cleaned.length % 4;
  if (rem === 1) {
    throw new ApiHttpError(400, 'INVALID_BASE64', 'Invalid base64 image payload');
  }
  if (rem > 0) {
    cleaned = cleaned.padEnd(cleaned.length + (4 - rem), '=');
  }
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ApiHttpError(400, 'INVALID_BASE64', 'Invalid base64 image payload');
  }

  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const estimatedBytes = (cleaned.length * 3) / 4 - padding;
  if (estimatedBytes <= 0) {
    throw new ApiHttpError(400, 'INVALID_BASE64', 'Empty base64 image payload');
  }
  if (estimatedBytes > maxBytes) {
    throw new ApiHttpError(413, 'PAYLOAD_TOO_LARGE', `Decoded image exceeds max size of ${maxBytes} bytes`);
  }

  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length > maxBytes) {
    throw new ApiHttpError(413, 'PAYLOAD_TOO_LARGE', `Decoded image exceeds max size of ${maxBytes} bytes`);
  }
  return buffer;
}

function enforceContentLength(c: Context, maxImageBytes: number): void {
  const rawCl = c.req.header('content-length');
  if (!rawCl) return;
  const parsed = Number(rawCl);
  const maxJsonBytes = Math.ceil(maxImageBytes * 1.45) + 65_536;
  if (Number.isFinite(parsed) && parsed > maxJsonBytes) {
    throw new ApiHttpError(
      413,
      'PAYLOAD_TOO_LARGE',
      `Request body exceeds max allowed limit for ${maxImageBytes} byte images`,
    );
  }
}

async function readBodyBytesCapped(c: Context, maxImageBytes: number): Promise<Buffer> {
  const maxJsonBytes = Math.ceil(maxImageBytes * 1.45) + 65_536;
  const body = c.req.raw.body;
  if (!body) {
    throw new ApiHttpError(400, 'INVALID_JSON', 'Request body is empty. Send JSON or multipart/form-data.');
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxJsonBytes) {
        await reader.cancel();
        throw new ApiHttpError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Request body exceeds max allowed limit for ${maxImageBytes} byte images`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

async function readJsonBody(c: Context, maxImageBytes: number): Promise<unknown> {
  const rawBytes = await readBodyBytesCapped(c, maxImageBytes);
  try {
    const text = rawBytes.toString('utf8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
  } catch {
    throw new ApiHttpError(
      400,
      'INVALID_JSON',
      'Request body must be valid JSON (or multipart/form-data with a file field).',
    );
  }
}

async function readProcessBody(c: Context, maxImageBytes: number): Promise<unknown> {
  const contentType = c.req.header('content-type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    return readJsonBody(c, maxImageBytes);
  }

  const rawBytes = await readBodyBytesCapped(c, maxImageBytes);
  let form: FormData;
  try {
    form = await new Request('http://internal.invalid', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: new Uint8Array(rawBytes),
    }).formData();
  } catch {
    throw new ApiHttpError(400, 'INVALID_JSON', 'Malformed multipart/form-data request body');
  }

  const out: Record<string, unknown> = {};
  const fileEntry = form.get('file') ?? form.get('image');
  if (fileEntry && typeof fileEntry !== 'string' && typeof fileEntry.arrayBuffer === 'function') {
    const fileBuf = Buffer.from(await fileEntry.arrayBuffer());
    if (fileBuf.length > maxImageBytes) {
      throw new ApiHttpError(413, 'PAYLOAD_TOO_LARGE', `Uploaded file exceeds max size of ${maxImageBytes} bytes`);
    }
    if (fileBuf.length > 0) {
      out.base64 = fileBuf.toString('base64');
    }
  }

  for (const key of ['base64', 'url', 'name', 'output', 'format', 'mode'] as const) {
    const v = form.get(key);
    if (typeof v === 'string' && v.trim() !== '' && !(key === 'base64' && out.base64)) {
      out[key] = v;
    }
  }

  const incUri = form.get('includeDataUri');
  if (typeof incUri === 'string' && incUri.trim() !== '') {
    out.includeDataUri = incUri.trim().toLowerCase() === 'true' || incUri.trim() === '1';
  }

  for (const numKey of ['quality', 'targetSizeKb'] as const) {
    const v = form.get(numKey);
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      out[numKey] = Number.isFinite(n) ? n : v;
    }
  }

  for (const jsonKey of ['resize', 'options', 'imgbb', 'webhook'] as const) {
    const v = form.get(jsonKey);
    if (typeof v === 'string' && v.trim() !== '') {
      try {
        out[jsonKey] = JSON.parse(v);
      } catch {
        throw new ApiHttpError(400, 'INVALID_JSON', `Form field '${jsonKey}' must contain valid JSON`);
      }
    }
  }

  return out;
}

export function createApp(deps: CreateAppDeps = {}): Hono {
  const config = deps.config ?? loadEnv();
  const challengeService =
    deps.challengeService ?? new HumanChallengeService(config.challengeSecret);
  const app = deps.app ?? new Hono();

  app.use('*', async (c, next) => {
    const requestedHeaders = c.req.header('access-control-request-headers')?.trim();
    const allowHeaders =
      requestedHeaders && /^[A-Za-z0-9!#$%&'*+\-.^_`|~,\s]{1,1024}$/.test(requestedHeaders)
        ? requestedHeaders
        : 'Content-Type, x-api-key, Authorization, Accept, Origin, X-Requested-With';

    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    c.header('Access-Control-Allow-Headers', allowHeaders);
    c.header('Access-Control-Max-Age', '86400');

    if (c.req.method === 'OPTIONS') {
      return c.body(null, 204);
    }

    await next();
  });

  app.onError((err, c) => {
    if (err instanceof ApiHttpError) {
      return c.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        },
        err.status,
      );
    }
    if (err instanceof TransportError || err instanceof DecodeError) {
      const details = err instanceof TransportError ? err.details : undefined;
      return c.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(details !== undefined ? { details } : {}),
          },
        },
        err.status as ContentfulStatusCode,
      );
    }
    return c.json(
      { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Image processing failed' } },
      500,
    );
  });

  const healthHandler = (c: Context) =>
    c.json({
      ok: true,
      limits: {
        maxImageBytes: config.maxImageBytes,
        demoMaxImageBytes: config.demoMaxImageBytes,
        maxInputPixels: config.maxInputPixels,
      },
    });
  app.get('/health', healthHandler);
  app.get('/health/', healthHandler);
  app.get('/api/health', healthHandler);
  app.get('/api/health/', healthHandler);

  const apiIndexHandler = (c: Context) =>
    c.json({
      ok: true,
      name: 'image-optimizer-api',
      endpoints: {
        process: 'POST /api/v1/process',
        demoChallenge: 'GET /api/demo/challenge',
        demoProcess: 'POST /api/demo/process',
        health: 'GET /health',
        docs: 'GET /docs',
      },
    });
  for (const apiPath of ['/api', '/api/', '/api/v1', '/api/v1/']) {
    app.get(apiPath, apiIndexHandler);
  }

  const publicAssets: Record<string, { file: string; contentType: string; cacheControl: string }> = {
    '/': { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache' },
    '/index.html': { file: 'index.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache' },
    '/docs': { file: 'docs.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache' },
    '/docs.html': { file: 'docs.html', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache' },
    '/app.js': { file: 'app.js', contentType: 'application/javascript; charset=utf-8', cacheControl: 'public, max-age=300' },
    '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8', cacheControl: 'public, max-age=300' },
  };

  for (const [routePath, meta] of Object.entries(publicAssets)) {
    app.get(routePath, (c) => {
      const candidates = [
        join(process.cwd(), 'public', meta.file),
        fileURLToPath(new URL(`../public/${meta.file}`, import.meta.url)),
      ];
      const filePath = candidates.find((candidate) => existsSync(candidate));
      if (!filePath) return c.notFound();
      const buf = readFileSync(filePath);
      return c.body(new Uint8Array(buf), 200, {
        'Content-Type': meta.contentType,
        'Cache-Control': meta.cacheControl,
      });
    });
  }

  app.get('/api/demo/challenge', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({
      ...challengeService.createChallenge(),
      imgbbServerConfigured: Boolean(config.imgbbApiKey),
    });
  });

  async function runProcessPipeline(payload: ProcessPayload, maxBytes: number) {
    let resolvedImgbbKey: string | undefined;
    if (payload.output === 'imgbb') {
      resolvedImgbbKey = payload.imgbb?.apiKey?.trim() || config.imgbbApiKey;
      if (!resolvedImgbbKey) {
        throw new ApiHttpError(
          503,
          'IMGBB_NOT_CONFIGURED',
          'imgBB API key is not configured on the server. Pass your own key in "imgbb": { "apiKey": "YOUR_KEY" }.',
        );
      }
    }

    const inputBuffer = payload.base64
      ? decodeBase64Input(payload.base64, maxBytes)
      : (
          await fetchRemoteImage(payload.url!, {
            maxBytes,
            lookupFn: deps.lookupFn,
            fetchFn: deps.fetchFn,
          })
        ).buffer;

    const mergedOptions =
      payload.quality !== undefined || payload.targetSizeKb !== undefined
        ? {
            ...payload.options,
            ...(payload.quality !== undefined ? { quality: payload.quality } : {}),
            ...(payload.targetSizeKb !== undefined ? { targetSizeKb: payload.targetSizeKb } : {}),
          }
        : payload.options;

    const result = await processImageBuffer(
      inputBuffer,
      {
        name: payload.name,
        format: payload.format,
        mode: payload.mode,
        resize: payload.resize,
        options: mergedOptions,
      },
      config.maxInputPixels,
    );

    const outputBase = {
      format: result.outputFormat,
      mimeType: result.mimeType,
      name: result.name,
      filename: result.filename,
      width: result.width,
      height: result.height,
      bytes: result.buffer.length,
      savingsPercent: result.savingsPercent,
      hasAlpha: result.hasAlpha,
    };

    const applied = {
      mode: payload.mode,
      pipeline: result.pipeline,
      sizeGuardTriggered: result.sizeGuardTriggered,
      ...(result.targetSizeReached !== undefined
        ? { targetSizeReached: result.targetSizeReached }
        : {}),
      params: result.appliedParams,
    };

    if (payload.output === 'imgbb') {
      const requestedExp = payload.imgbb?.expiration;
      const effectiveExp =
        requestedExp === 0 || requestedExp === null
          ? undefined
          : (requestedExp ?? config.imgbbDefaultExpiration);
      const imgbbRes = await uploadToImgbb({
        buffer: result.buffer,
        filename: result.filename,
        name: result.name,
        mimeType: result.mimeType,
        apiKey: resolvedImgbbKey!,
        expiration: effectiveExp,
        fetchFn: deps.fetchFn,
      });
      const data = imgbbRes.data as {
        url?: string;
        display_url?: string;
        url_viewer?: string;
        delete_url?: string;
      };
      return {
        ok: true,
        input: result.input,
        output: {
          type: 'imgbb' as const,
          ...outputBase,
          ...(typeof data.url === 'string' ? { url: data.url } : {}),
          ...(typeof data.display_url === 'string' ? { displayUrl: data.display_url } : {}),
          ...(typeof data.url_viewer === 'string' ? { viewerUrl: data.url_viewer } : {}),
          ...(typeof data.delete_url === 'string' ? { deleteUrl: data.delete_url } : {}),
          imgbb: imgbbRes,
        },
        applied,
      };
    }

    if (payload.output === 'webhook') {
      const webhookRes = await uploadToWebhook({
        target: payload.webhook!,
        image: {
          buffer: result.buffer,
          filename: result.filename,
          name: result.name,
          format: result.outputFormat,
          mimeType: result.mimeType,
          width: result.width,
          height: result.height,
        },
        lookupFn: deps.lookupFn,
        fetchFn: deps.fetchFn,
      });
      return {
        ok: true,
        input: result.input,
        output: {
          type: 'webhook' as const,
          ...outputBase,
          webhook: webhookRes,
        },
        applied,
      };
    }

    const base64 = result.buffer.toString('base64');
    return {
      ok: true,
      input: result.input,
      output: {
        type: 'base64' as const,
        ...outputBase,
        base64,
        ...(payload.includeDataUri ? { dataUri: `data:${result.mimeType};base64,${base64}` } : {}),
      },
      applied,
    };
  }

  const handleV1Process = async (c: Context) => {
    if (config.apiKeys.length === 0) {
      throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'API keys are not configured');
    }

    const providedKey = extractBearerOrHeaderKey(c.req.raw.headers);
    if (!verifyApiKey(providedKey, config.apiKeys)) {
      throw new ApiHttpError(401, 'UNAUTHORIZED', 'Missing or invalid API key');
    }

    enforceContentLength(c, config.maxImageBytes);
    const raw = await readProcessBody(c, config.maxImageBytes);
    const parsed = ProcessInputSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiHttpError(
        400,
        'VALIDATION_ERROR',
        'Invalid request parameters',
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }

    return c.json(await runProcessPipeline(parsed.data, config.maxImageBytes));
  };

  app.post('/api/v1/process', handleV1Process);
  app.post('/api/v1/process/', handleV1Process);

  const v1MethodNotAllowed = (c: Context) => {
    c.header('Allow', 'POST, OPTIONS');
    return c.json(
      {
        ok: false,
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message:
            'Use POST /api/v1/process with Content-Type: application/json and header x-api-key (or Authorization: Bearer). See /docs for Postman setup.',
        },
      },
      405,
    );
  };
  app.all('/api/v1/process', v1MethodNotAllowed);
  app.all('/api/v1/process/', v1MethodNotAllowed);

  const handleDemoProcess = async (c: Context) => {
    enforceContentLength(c, config.demoMaxImageBytes);
    const raw = await readJsonBody(c, config.demoMaxImageBytes);
    const parsed = DemoProcessSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ApiHttpError(
        400,
        'VALIDATION_ERROR',
        'Invalid demo request parameters',
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }

    const verification = challengeService.verifySubmission({
      token: parsed.data.challenge.token,
      answer: parsed.data.challenge.answer,
      honeypot: parsed.data.challenge.honeypot,
      clientIp: getClientIp(c),
    });

    if (!verification.ok) {
      const status = verification.reason === 'rate_limited' ? 429 : 403;
      throw new ApiHttpError(
        status,
        `CHALLENGE_${(verification.reason ?? 'failed').toUpperCase()}`,
        verification.reason === 'rate_limited'
          ? 'Too many demo requests, please wait a minute'
          : 'Human verification failed or expired, please refresh challenge',
      );
    }

    const { challenge: _challenge, ...processPayload } = parsed.data;
    return c.json(await runProcessPipeline(processPayload, config.demoMaxImageBytes));
  };

  app.post('/api/demo/process', handleDemoProcess);
  app.post('/api/demo/process/', handleDemoProcess);

  const demoMethodNotAllowed = (c: Context) => {
    c.header('Allow', 'POST, OPTIONS');
    return c.json(
      {
        ok: false,
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: 'Use POST /api/demo/process with JSON body and solved human challenge token.',
        },
      },
      405,
    );
  };
  app.all('/api/demo/process', demoMethodNotAllowed);
  app.all('/api/demo/process/', demoMethodNotAllowed);

  app.notFound((c) => {
    c.header('Access-Control-Allow-Origin', '*');
    if (c.req.path.startsWith('/api') || c.req.method !== 'GET') {
      return c.json(
        {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `Route ${c.req.method} ${c.req.path} not found. Main endpoint is POST /api/v1/process (see /docs).`,
          },
        },
        404,
      );
    }
    return c.text('404 Not Found', 404);
  });

  return app;
}
