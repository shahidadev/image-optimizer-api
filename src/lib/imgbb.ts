import { TransportError } from './fetch-image.js';

export const IMGBB_MAX_BYTES = 33_554_432; // 32 MiB official imgBB upload limit

export interface ImgbbApiResponse {
  data: Record<string, unknown>;
  success: boolean;
  status: number;
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

export async function uploadToImgbb(opts: {
  buffer: Buffer;
  filename: string;
  name: string;
  mimeType: string;
  apiKey: string;
  expiration?: number | null;
  fetchFn?: typeof fetch;
}): Promise<ImgbbApiResponse> {
  if (!opts.apiKey) {
    throw new TransportError(503, 'IMGBB_NOT_CONFIGURED', 'imgBB API key is not configured');
  }

  if (opts.buffer.length > IMGBB_MAX_BYTES) {
    throw new TransportError(
      413,
      'PAYLOAD_TOO_LARGE',
      `Image exceeds imgBB maximum limit of ${IMGBB_MAX_BYTES} bytes (32 MiB)`,
    );
  }

  const form = new FormData();
  form.append('key', opts.apiKey);
  form.append('image', new Blob([new Uint8Array(opts.buffer)], { type: opts.mimeType }), opts.filename);
  form.append('name', opts.name);

  if (opts.expiration !== undefined && opts.expiration !== null && opts.expiration > 0) {
    const clamped = Math.min(15_552_000, Math.max(60, Math.round(opts.expiration)));
    form.append('expiration', String(clamped));
  }

  const fetchFn = opts.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn('https://api.imgbb.com/1/upload', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new TransportError(504, 'FETCH_TIMEOUT', 'imgBB upload timed out');
    }
    throw new TransportError(502, 'IMGBB_UPLOAD_FAILED', 'Failed to upload image to imgBB');
  }

  let parsed: Record<string, unknown> | null = null;
  let rawText = '';
  try {
    rawText = await res.text();
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const upstreamMsg =
      typeof (parsed?.error as { message?: unknown } | undefined)?.message === 'string'
        ? (parsed!.error as { message: string }).message
        : rawText.slice(0, 200);
    const cleanMsg = redactSecret(upstreamMsg || `HTTP ${res.status}`, opts.apiKey);
    throw new TransportError(
      res.status >= 400 && res.status < 500 ? 422 : 502,
      'IMGBB_UPLOAD_FAILED',
      `imgBB rejected upload: ${cleanMsg}`,
    );
  }

  if (!parsed || parsed.success !== true || !parsed.data || typeof parsed.data !== 'object') {
    throw new TransportError(502, 'IMGBB_UPLOAD_FAILED', 'Unexpected response payload from imgBB');
  }

  return parsed as unknown as ImgbbApiResponse;
}
