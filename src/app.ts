import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  extractBearerOrHeaderKey,
  HumanChallengeService,
  resolveAllowedCorsOrigin,
  verifyApiKey,
} from './lib/auth.js';
import { DecodeError } from './lib/decode.js';
import { loadEnv, type AppConfig } from './lib/env.js';
import { fetchRemoteImage, TransportError, type LookupAllFn } from './lib/fetch-image.js';
import { processImageBuffer } from './lib/pipeline.js';
import { uploadToTmpfiles } from './lib/tmpfiles.js';
import { DemoProcessSchema, ProcessInputSchema, type ProcessPayload } from './schemas.js';

export interface CreateAppDeps {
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

  const cleaned = payload.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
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

async function readJsonBody(c: Context, maxImageBytes: number): Promise<unknown> {
  const maxJsonBytes = Math.ceil(maxImageBytes * 1.45) + 65_536;
  const body = c.req.raw.body;
  if (!body) {
    throw new ApiHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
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

  try {
    const text = Buffer.concat(chunks, total).toString('utf8');
    return JSON.parse(text);
  } catch {
    throw new ApiHttpError(400, 'INVALID_JSON', 'Request body must be valid JSON');
  }
}

export function createApp(deps: CreateAppDeps = {}): Hono {
  const config = deps.config ?? loadEnv();
  const challengeService =
    deps.challengeService ?? new HumanChallengeService(config.challengeSecret);
  const app = new Hono();

  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    await next();
  });

  app.use('/api/v1/*', async (c, next) => {
    const allowedOrigin = resolveAllowedCorsOrigin(c.req.header('origin'), config.corsOrigins);
    if (allowedOrigin) {
      c.header('Access-Control-Allow-Origin', allowedOrigin);
      c.header('Vary', 'Origin');
    }

    if (c.req.method === 'OPTIONS') {
      if (allowedOrigin) {
        c.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
        c.header('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Authorization');
        c.header('Access-Control-Max-Age', '86400');
      }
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
      return c.json(
        { ok: false, error: { code: err.code, message: err.message } },
        err.status as ContentfulStatusCode,
      );
    }
    return c.json(
      { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Image processing failed' } },
      500,
    );
  });

  app.get('/health', (c) => {
    return c.json({
      ok: true,
      limits: {
        maxImageBytes: config.maxImageBytes,
        demoMaxImageBytes: config.demoMaxImageBytes,
        maxInputPixels: config.maxInputPixels,
      },
    });
  });

  app.get('/api/demo/challenge', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(challengeService.createChallenge());
  });

  async function runProcessPipeline(payload: ProcessPayload, maxBytes: number) {
    const inputBuffer = payload.base64
      ? decodeBase64Input(payload.base64, maxBytes)
      : (
          await fetchRemoteImage(payload.url!, {
            maxBytes,
            lookupFn: deps.lookupFn,
            fetchFn: deps.fetchFn,
          })
        ).buffer;

    const result = await processImageBuffer(
      inputBuffer,
      {
        format: payload.format,
        mode: payload.mode,
        resize: payload.resize,
        options: payload.options,
      },
      config.maxInputPixels,
    );

    const outputBase = {
      format: result.outputFormat,
      mimeType: result.mimeType,
      width: result.width,
      height: result.height,
      bytes: result.buffer.length,
      savingsPercent: result.savingsPercent,
      hasAlpha: result.hasAlpha,
    };

    if (payload.output === 'tmpfiles') {
      const uploaded = await uploadToTmpfiles(
        result.buffer,
        `processed.${result.outputFormat}`,
        result.mimeType,
        payload.expireSeconds ?? config.tmpfilesDefaultExpire,
        deps.fetchFn,
      );
      return {
        ok: true,
        input: result.input,
        output: {
          type: 'tmpfiles' as const,
          ...outputBase,
          url: uploaded.url,
          directUrl: uploaded.directUrl,
          expiresInSeconds: uploaded.expiresInSeconds,
        },
        applied: {
          mode: payload.mode,
          pipeline: result.pipeline,
          sizeGuardTriggered: result.sizeGuardTriggered,
          ...(result.targetSizeReached !== undefined
            ? { targetSizeReached: result.targetSizeReached }
            : {}),
          params: result.appliedParams,
        },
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
      applied: {
        mode: payload.mode,
        pipeline: result.pipeline,
        sizeGuardTriggered: result.sizeGuardTriggered,
        ...(result.targetSizeReached !== undefined
          ? { targetSizeReached: result.targetSizeReached }
          : {}),
        params: result.appliedParams,
      },
    };
  }

  app.post('/api/v1/process', async (c) => {
    if (config.apiKeys.length === 0) {
      throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'API keys are not configured');
    }

    const providedKey = extractBearerOrHeaderKey(c.req.raw.headers);
    if (!verifyApiKey(providedKey, config.apiKeys)) {
      throw new ApiHttpError(401, 'UNAUTHORIZED', 'Missing or invalid API key');
    }

    enforceContentLength(c, config.maxImageBytes);
    const raw = await readJsonBody(c, config.maxImageBytes);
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
  });

  app.post('/api/demo/process', async (c) => {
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
  });

  return app;
}
