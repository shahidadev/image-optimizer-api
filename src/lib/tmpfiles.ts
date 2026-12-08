import { normalizeTmpfilesUrl, TransportError } from './fetch-image.js';

export interface TmpfilesUploadResult {
  url: string;
  directUrl: string;
  expiresInSeconds: number;
}

export async function uploadToTmpfiles(
  buffer: Buffer,
  filename: string,
  mimeType: string,
  expireSeconds = 3600,
  fetchFn: typeof fetch = fetch,
): Promise<TmpfilesUploadResult> {
  const clampedExpire = Math.min(172800, Math.max(60, Math.round(expireSeconds)));
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);
  form.append('expire', String(clampedExpire));

  let res: Response;
  try {
    res = await fetchFn('https://tmpfiles.org/api/v1/upload', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new TransportError(502, 'TMPFILES_UPLOAD_FAILED', 'Failed to upload output image to tmpfiles.org');
  }

  if (!res.ok) {
    throw new TransportError(
      502,
      'TMPFILES_UPLOAD_FAILED',
      `tmpfiles.org upload failed with HTTP ${res.status}`,
    );
  }

  let data: { status?: string; data?: { url?: string } };
  try {
    data = (await res.json()) as { status?: string; data?: { url?: string } };
  } catch {
    throw new TransportError(502, 'TMPFILES_UPLOAD_FAILED', 'Invalid JSON returned by tmpfiles.org');
  }

  const url = data?.data?.url;
  if (data?.status !== 'success' || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new TransportError(502, 'TMPFILES_UPLOAD_FAILED', 'Unexpected response payload from tmpfiles.org');
  }

  return {
    url,
    directUrl: normalizeTmpfilesUrl(url),
    expiresInSeconds: clampedExpire,
  };
}
