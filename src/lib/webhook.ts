import { requestPublicUrl, TransportError, type LookupAllFn } from './fetch-image.js';

export interface WebhookTargetOptions {
  url: string;
  method?: 'POST' | 'PUT';
  payloadFormat?: 'multipart' | 'binary' | 'json';
  fileFieldName?: string;
  extraFields?: Record<string, string>;
  headers?: Record<string, string>;
  cookie?: string;
  timeoutMs?: number;
}

export interface WebhookUploadResult {
  url: string;
  method: 'POST' | 'PUT';
  payloadFormat: 'multipart' | 'binary' | 'json';
  status: number;
  contentType: string | null;
  truncated: boolean;
  body: unknown;
}

const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'keep-alive',
  'proxy-connection',
]);

function buildValidatedHeaders(
  target: WebhookTargetOptions,
  payloadFormat: 'multipart' | 'binary' | 'json',
  defaultContentType: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const cookieParts: string[] = [];

  if (target.headers) {
    for (const [rawKey, rawVal] of Object.entries(target.headers)) {
      if (!/^[A-Za-z0-9-]+$/.test(rawKey) || /[^\t\x20-\x7e]/.test(rawVal)) {
        throw new TransportError(400, 'INVALID_HEADER', `Invalid header name or value: ${rawKey}`);
      }
      const lower = rawKey.toLowerCase();
      if (FORBIDDEN_HEADERS.has(lower)) {
        throw new TransportError(400, 'FORBIDDEN_HEADER', `Header '${rawKey}' cannot be overridden`);
      }
      if (payloadFormat === 'multipart' && lower === 'content-type') {
        throw new TransportError(
          400,
          'FORBIDDEN_HEADER',
          'Content-Type cannot be overridden for multipart uploads',
        );
      }
      if (lower === 'cookie') {
        if (rawVal.trim()) cookieParts.push(rawVal.trim());
        continue;
      }
      out[rawKey] = rawVal;
    }
  }

  if (target.cookie !== undefined) {
    if (/[^\t\x20-\x7e]/.test(target.cookie)) {
      throw new TransportError(400, 'INVALID_HEADER', 'Invalid control characters in cookie');
    }
    if (target.cookie.trim()) {
      cookieParts.push(target.cookie.trim());
    }
  }

  if (cookieParts.length > 0) {
    out['Cookie'] = cookieParts.join('; ');
  }

  const hasContentType = Object.keys(out).some((k) => k.toLowerCase() === 'content-type');
  if (!hasContentType) {
    out['Content-Type'] = defaultContentType;
  }

  return out;
}

export async function uploadToWebhook(opts: {
  target: WebhookTargetOptions;
  image: {
    buffer: Buffer;
    filename: string;
    name: string;
    format: string;
    mimeType: string;
    width: number;
    height: number;
  };
  lookupFn?: LookupAllFn;
  fetchFn?: typeof fetch;
}): Promise<WebhookUploadResult> {
  const { target, image } = opts;
  const payloadFormat = target.payloadFormat ?? 'multipart';
  const method = target.method ?? (payloadFormat === 'binary' ? 'PUT' : 'POST');
  const fileFieldName = target.fileFieldName?.trim() || 'file';

  let body: Buffer;
  let defaultContentType: string;

  if (payloadFormat === 'multipart') {
    const form = new FormData();
    if (target.extraFields) {
      for (const [k, v] of Object.entries(target.extraFields)) {
        if (k === fileFieldName) continue;
        form.append(k, v);
      }
    }
    form.append(
      fileFieldName,
      new Blob([new Uint8Array(image.buffer)], { type: image.mimeType }),
      image.filename,
    );
    const serialized = new Request('http://internal.invalid', { method: 'POST', body: form });
    defaultContentType = serialized.headers.get('content-type') || 'multipart/form-data';
    body = Buffer.from(await serialized.arrayBuffer());
  } else if (payloadFormat === 'binary') {
    body = image.buffer;
    defaultContentType = image.mimeType;
  } else {
    const payload = {
      ...(target.extraFields ?? {}),
      name: image.name,
      filename: image.filename,
      format: image.format,
      mimeType: image.mimeType,
      bytes: image.buffer.length,
      width: image.width,
      height: image.height,
      base64: image.buffer.toString('base64'),
    };
    body = Buffer.from(JSON.stringify(payload), 'utf8');
    defaultContentType = 'application/json';
  }

  const headers = buildValidatedHeaders(target, payloadFormat, defaultContentType);
  if (payloadFormat === 'binary') {
    const hasFnHeader = Object.keys(headers).some((k) => k.toLowerCase() === 'x-image-filename');
    if (!hasFnHeader) headers['X-Image-Filename'] = image.filename;
  }

  const res = await requestPublicUrl(target.url, {
    method,
    headers,
    body,
    maxResponseBytes: 16_384,
    abortOnOverflow: false,
    allowRedirects: false,
    timeoutMs: target.timeoutMs ?? 15_000,
    lookupFn: opts.lookupFn,
    fetchFn: opts.fetchFn,
  });

  const contentType = res.headers.get('content-type');
  const textBody = res.buffer.toString('utf8');
  let parsedBody: unknown = textBody;
  if (contentType && /json/i.test(contentType)) {
    try {
      parsedBody = JSON.parse(textBody);
    } catch {
      parsedBody = textBody;
    }
  }

  if (!res.ok) {
    throw new TransportError(
      502,
      'WEBHOOK_UPSTREAM_ERROR',
      `Target upload endpoint returned HTTP ${res.status}`,
      { targetStatus: res.status, targetBody: parsedBody },
    );
  }

  return {
    url: res.finalUrl,
    method,
    payloadFormat,
    status: res.status,
    contentType,
    truncated: res.truncated,
    body: parsedBody,
  };
}
