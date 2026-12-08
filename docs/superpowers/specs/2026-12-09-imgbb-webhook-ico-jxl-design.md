# Design Spec: imgBB Upload, Custom Endpoint Upload, Image Naming & Optimized `.ico`/`.jxl` Output

**Date:** 2026-09-12 (Local workspace expansion on `feat/image-conv-comp`)  
**Approach:** Single-package zero-new-dependency expansion on existing TypeScript + Hono + `sharp` + `@jsquash/jxl` codebase  
**Size Classification:** Project Feature Expansion

---

## 1. Intent & Why

Replace `tmpfiles.org` (which lacked reliable direct download links) with **`imgBB`** (`https://api.imgbb.com/1/upload`, 32 MB limit, rich metadata response), add **custom authenticated endpoint uploads (`output: "webhook"`)** with caller-supplied headers/cookies, add a custom **`name`** parameter for filenames, and add optimized **`.ico`** and **`.jxl`** output encoding—exposing every feature on both `POST /api/v1/process` and the human-gated `/` demo (`POST /api/demo/process`), with complete documentation in `/docs`, `README.md`, and `DOC.md`.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Remove `tmpfiles.org` completely:** Remove `src/lib/tmpfiles.ts`, remove `normalizeTmpfilesUrl()` from `src/lib/fetch-image.ts`, remove `TMPFILES_DEFAULT_EXPIRE` / `expireSeconds`, and remove all `tmpfiles` UI/docs references. Input `url` accepts direct `http(s)` image URLs only.
- **`imgBB` Output (`output: "imgbb"`):** Upload processed bytes via `POST https://api.imgbb.com/1/upload` (`multipart/form-data`, max 32 MB) using `IMGBB_API_KEY` env var (or optional request-level `imgbb.apiKey`), optional `name`, and optional `imgbb.expiration` (`60..15552000` seconds). Return convenience URLs (`url`, `displayUrl`, `viewerUrl`, `deleteUrl`) **plus** the complete official `imgBB` JSON response (`data`, `success`, `status`) verbatim inside `output.imgbb`.
- **Custom Authenticated Endpoint Upload (`output: "webhook"`):** Upload the processed image directly to a caller-specified `webhook.url` supporting `multipart`, `binary`, or `json` payloads, `POST`/`PUT`, custom `fileFieldName`, `extraFields`, custom `headers`, and `cookie`—hardened by the shared SSRF guard (`requestPublicUrl`) and returning target HTTP status + bounded response snippet.
- **Custom Image `name`:** Optional `name` field sanitized into `output.name` and `output.filename` (`<name>.<ext>`), applied across `base64` metadata/downloads, `imgbb`, and `webhook`.
- **Optimized `.ico` & `.jxl` Outputs:**
  - `format: "ico"`: PNG-compressed RGBA frames packed into a valid `.ico` container (zero new npm packages), honoring the ICO 256×256 max spec limit and optional `options.icoSizes` multi-size icon packing.
  - `format: "jxl"`: WASM encoding via `@jsquash/jxl/encode.js` with full alpha support, tuned `auto` defaults (`quality: 78`, `effort: 4`), `lossless`, `progressive`, and `targetSizeKb` support.
- **Full Demo Parity + Complete Docs:** Expose all features on `/` (gated by the existing stateless SVG puzzle, honeypot, and per-IP burst limiter—still zero API keys leaked to `public/`) and update `/docs`, `README.md`, and `DOC.md`.

### Non-Goals (Ponytail)
- No persistent webhook retry queue, job database, or async callbacks.
- No hardcoded `imgBB` API keys in source code, `public/` assets, or committed `.env.example` (live key lives only in `.env` / Vercel env vars).
- No `.bmp` output encoder or vector `.svg` output.

### Anti-Goals
- Never allow `webhook.url` to bypass DNS/IP-pinning SSRF protections (private IPs, loopback, link-local metadata, or HTTP redirects on upload).
- Never pass unsafe hop-by-hop headers (`host`, `content-length`, `transfer-encoding`, `connection`) or CRLF-injected headers into outbound webhook uploads.
- Never leak `IMGBB_API_KEY` or `API_KEYS` into client JS/HTML or sanitized error messages.

---

## 3. Environment Variables & Limits

Update `AppConfig` (`src/lib/env.ts`) and `.env.example`:
- Remove `tmpfilesDefaultExpire` / `TMPFILES_DEFAULT_EXPIRE`.
- Add:
  - `IMGBB_API_KEY`: Optional string in env (required at request time if `output: "imgbb"` is used without `imgbb.apiKey`).
  - `IMGBB_DEFAULT_EXPIRATION`: Optional integer clamped `60..15552000` (if unset, uploads have no expiration unless caller passes `imgbb.expiration`).
- Keep existing `API_KEYS`, `CHALLENGE_SECRET`, `CORS_ORIGINS`, `MAX_IMAGE_BYTES` (25 MB), `DEMO_MAX_IMAGE_BYTES` (10 MB), `MAX_INPUT_PIXELS` (64 MP), `PORT` (3000).
- `IMGBB_MAX_BYTES = 33_554_432` (32 MiB) enforced before calling `api.imgbb.com`.

---

## 4. Shared SSRF-Safe Outbound HTTP Core (`src/lib/fetch-image.ts`)

Extract `resolveAndValidateHost()` + `pinnedNodeFetch()` into a shared helper `requestPublicUrl(rawUrl, opts)`:
- Validates `http:` / `https:` only, rejects embedded `user:pass@` credentials.
- Resolves all DNS records via `lookupFn`, verifies every address via `isPublicIp()`, and pins Node `http.request` / `https.request` `lookup` to the validated addresses (supporting `options.all` for dual-stack fallback).
- Supports `method` (`GET` | `POST` | `PUT`), optional `headers`, optional `body: Buffer`, `timeoutMs`, and `allowRedirects: boolean`:
  - `fetchRemoteImage()` uses `allowRedirects: true` (`maxRedirects: 3`), re-validating every `Location` hop.
  - `uploadToWebhook()` uses `allowRedirects: false` (rejects `3xx` redirect responses on upload with `502 WEBHOOK_REDIRECT_BLOCKED` so POST/PUT payloads + auth cookies never leak to a redirect target).
- Streams responses with a strict byte ceiling (`maxBytes` for images; `16_384` bytes for webhook responses).

---

## 5. `imgBB` Client (`src/lib/imgbb.ts`) & Custom Webhook (`src/lib/webhook.ts`)

### `imgBB` (`output: "imgbb"`)
- `uploadToImgbb({ buffer, filename, baseName, mimeType, apiKey, expiration, fetchFn })`:
  - Rejects if `buffer.length > 33_554_432` with `413 PAYLOAD_TOO_LARGE`.
  - Posts `multipart/form-data` to `https://api.imgbb.com/1/upload`:
    - `key`: `apiKey`
    - `image`: `Blob` with `filename` (`<baseName>.<ext>`)
    - `name`: `baseName`
    - `expiration`: `String(clampedExpiration)` (only when provided)
  - Uses `AbortSignal.timeout(20_000)`.
  - On non-2xx or invalid payload, throws `TransportError(res.status >= 400 && res.status < 500 ? 422 : 502, 'IMGBB_UPLOAD_FAILED', sanitizedMessage)` without ever echoing `apiKey`.
  - Returns the parsed official JSON `{ data, success, status }` verbatim.

### Custom Endpoint Upload (`output: "webhook"`)
- Schema `webhook`:
  - `url`: required `http(s)` string (`1..2048`)
  - `payloadFormat`: `'multipart' | 'binary' | 'json'` (default `'multipart'`)
  - `method`: `'POST' | 'PUT'` (defaults to `'PUT'` when `payloadFormat === 'binary'`, else `'POST'`)
  - `fileFieldName`: string `1..64` (default `'file'`, used when `payloadFormat === 'multipart'`)
  - `extraFields`: optional `Record<string, string>` (max 20 entries; appended to multipart `FormData` or merged into JSON payload without overwriting `base64`/`filename`/`mimeType`/`fileFieldName`)
  - `headers`: optional `Record<string, string>` (max 30 entries)
  - `cookie`: optional string (`1..4096`)
  - `timeoutMs`: optional int `1000..30000` (default `15000`)
- Header & Cookie rules:
  - Reject CR/LF (`\r`, `\n`) in header keys/values and cookie (`400 VALIDATION_ERROR`).
  - Block dangerous headers (`host`, `content-length`, `transfer-encoding`, `connection`, `content-type` when `payloadFormat === 'multipart'`).
  - If `cookie` is provided, set `Cookie` header (overriding or setting if `headers['cookie']` not provided; if both provided, `cookie` takes precedence or fails validation—Builder call: join/prefer explicit `cookie` if `headers` lacks case-insensitive `cookie`, or merge `hCookie; cookie`).
- Payload construction:
  - `multipart`: build standard `multipart/form-data` buffer + boundary (using Web `new Request('http://internal', { method: 'POST', body: formData })` serialized via `arrayBuffer()` + exact `content-type` header so `pinnedNodeFetch` sends raw `Buffer` cleanly through IP-pinned sockets!).
  - `binary`: raw `result.buffer` with `Content-Type: result.mimeType` and `X-Image-Filename: <filename>`.
  - `json`: `JSON.stringify({ ...safeExtraFields, name, filename, format, mimeType, bytes, width, height, base64 })` with `Content-Type: application/json`.
- Response handling:
  - Reads up to `16_384` bytes (`truncated: boolean`). Parses JSON if `content-type` is JSON and valid, else UTF-8 text.
  - If target status `< 200 || >= 300`, throws `TransportError(502, 'WEBHOOK_UPSTREAM_ERROR', \`Target endpoint returned HTTP ${status}\`, { targetStatus: status, targetBody })` so errors carry full diagnostic details; on `2xx`, returns `output.webhook = { url, method, payloadFormat, status, contentType, truncated, body }`.

---

## 6. Name Sanitization & `.ico` / `.jxl` Output Encoders

### Image Naming (`name`)
- `sanitizeImageName(raw?: string, targetFormat: ConcreteFormat)`:
  - If omitted/blank: `baseName = 'processed'`.
  - Else strip directory segments (`split(/[/\\]/).pop()`), strip a known trailing extension if it matches an image extension (`.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, `.tiff`, `.tif`, `.ico`, `.jxl`, `.bmp`), replace unsafe characters with `-`, trim leading/trailing dots/dashes, limit to 80 chars, fallback `'processed'`.
  - `filename = \`${baseName}.${targetFormat}\``.

### `.ico` Output (`format: "ico"`)
- Optional `options.icoSizes?: number[]` (1–6 unique integers, each `1..256`; rejected alongside `resize` via Zod cross-field check, and rejected if `format !== 'ico'`).
- Frame generation:
  - If `icoSizes` is specified: for each size `s` (sorted ascending), clone `base`, resize `{ width: s, height: s, fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }`, encode optimized PNG (`mode === 'auto'` picks smaller of `palette: true` vs lossless `palette: false`, `compressionLevel: 9`, `adaptiveFiltering: true`).
  - If `icoSizes` is omitted: if post-resize dimensions exceed `256` on width or height, apply `.resize({ width: 256, height: 256, fit: 'inside', withoutEnlargement: true })`; encode optimized PNG (`targetSizeKb` supported on single-frame ICO via binary search on palette PNG).
- ICO binary packer (`packPngsToIco(frames)`):
  - 6-byte `ICONDIR` (`0, 1, count`) + `16 * count` byte `ICONDIRENTRY` (`bWidth = w === 256 ? 0 : w`, `bHeight = h === 256 ? 0 : h`, `0, 0, planes=1, bpp=32, bytesInRes, imageOffset`) + concatenated PNG payloads.
  - Output: `mimeType: 'image/x-icon'`, `width`/`height`/`hasAlpha` from the largest packed frame.

### `.jxl` Output (`format: "jxl"`)
- Lazy-compile `@jsquash/jxl/codec/enc/jxl_enc.wasm` via `init(wasmModule)` (same pattern as `getJxlDecoder()`).
- Extract post-transform 4-channel RGBA buffer via `base.clone().ensureAlpha().raw().toBuffer({ resolveWithObject: true })` (wrapped in existing `DecodeError` error mapper).
- Copy `Uint8ClampedArray` into `ImageData`-shaped object `{ data: new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength), width: info.width, height: info.height }`.
- Options:
  - `mode === 'auto'`: `{ quality: 78, effort: 4, lossless: false, progressive: false }` merged with user overrides (`effort` clamped `1..9`).
  - `mode === 'manual'`: `{ quality: 75, effort: 4, lossless: false, progressive: false }` merged with user overrides (`effort` clamped `1..9`).
  - `lossless: true` -> `{ lossless: true, quality: 100, effort }`.
  - Supports `targetSizeKb` binary search (`[25..95]`, 5 steps).
  - Return exact sliced `Buffer.from(new Uint8Array(encodedArrayBuffer))` (asserting non-empty `FF 0A` or ISOBMFF output).
  - Output: `mimeType: 'image/jxl'`, `hasAlpha: decoded.hasAlpha`.
- Note: Add `'ico'` and `'jxl'` to `ENCODABLE_SET` so `mode: 'manual', format: 'auto'` and `mode: 'auto', format: 'auto'` size-first fallback recognize them cleanly.

---

## 7. Security & Demo Parity (`/` & `/api/demo/process`)

- All new features (`format: "ico" | "jxl"`, `name`, `output: "imgbb" | "webhook"`, `options.icoSizes`) work identically on `POST /api/v1/process` and `POST /api/demo/process`.
- `POST /api/demo/process` remains protected by:
  - Stateless HMAC-signed SVG arithmetic challenge (90s TTL, single-use replay block on warm container)
  - Honeypot field
  - Warm-instance per-IP rate limit (10/min)
  - `DEMO_MAX_IMAGE_BYTES` (10 MB) and `MAX_INPUT_PIXELS` (64 MP)
  - SSRF validation on both `url` input and `webhook.url` upload
- `IMGBB_API_KEY` is never exposed to `public/` assets; `public/index.html` offers an optional user-supplied imgBB key field that falls back server-side to `IMGBB_API_KEY` when left blank.
