# Image Optimizer API (`image-optimizer-api`) — Complete Technical Documentation

This document provides the full engineering reference for **Image Optimizer API** ([github.com/shahidadev/image-optimizer-api](https://github.com/shahidadev/image-optimizer-api)), covering architecture, security controls, image formats (including `.ico` and `.jxl`), custom file naming, **imgBB** integration (including permanent never-expire uploads), authenticated **webhook** uploads, Postman setup, schemas, and troubleshooting.

---

## 1. Architecture Overview

- **HTTP App (`src/hono-app.ts`)**: Built on Hono (`src/local-server.ts` for standalone Node, `src/index.ts` for Vercel serverless).
- **Environment & Security (`src/lib/env.ts`, `src/lib/auth.ts`)**:
  - Timing-safe API key comparison and `HumanChallengeService` live in `src/lib/auth.ts`.
  - Open wildcard CORS (`Access-Control-Allow-Origin: *`) across all endpoints and `OPTIONS` preflights with zero `.env` origin configuration needed.
  - Stateless HMAC-SHA256 SVG arithmetic challenge + honeypot + per-IP fixed-window rate limiter (10 attempts / 60s) + replay cache for `/api/demo/process`.
- **SSRF-Safe HTTP Transport (`src/lib/fetch-image.ts`)**:
  - Validates protocols (`http:` / `https:` only), resolves hostnames with custom `lookupFn` support, blocks private/loopback/link-local/CGNAT/metadata IPs on initial request and redirect hops (`requestPublicUrl`), and rejects non-image HTML payloads via magic-byte format inspection.
- **Decode & Pipeline (`src/lib/decode.ts`, `src/lib/pipeline.ts`)**:
  - Decodes SVG, GIF, WebP, TIFF, PNG, JPEG, AVIF, HEIF via `sharp`, BMP via `bmp-js`, ICO via `decode-ico`, and JPEG XL (`.jxl`) via `@jsquash/jxl/decode.js`.
  - Optimizes, resizes, flattens alpha, searches quality for `targetSizeKb`, sanitizes output `name`, and encodes to `webp`, `avif`, `jpeg`, `png`, `gif`, `tiff`, `ico`, or `jxl`.
- **Upload Integrations (`src/lib/imgbb.ts`, `src/lib/webhook.ts`)**:
  - `uploadToImgbb`: Uploads processed images up to **32 MiB** (`33,554,432` bytes) to `https://api.imgbb.com/1/upload` and returns imgBB's complete official JSON response.
  - `uploadToWebhook`: Dispatches processed images to caller-defined endpoints with `multipart`, `binary`, or `json` payloads, custom `headers`, and `cookie`.
- **Static Playground & Docs (`public/index.html`, `public/app.js`, `public/docs.html`, `public/styles.css`)**:
  - Exposes all image options, custom `name`, `.ico`/`icoSizes`, `.jxl`, `imgbb`, and `webhook` on `/`, calling `/api/demo/challenge` and `/api/demo/process` without ever touching private keys.

---

## 2. Endpoints & Authentication

| Endpoint | Method | Auth | Max Body | Description |
| --- | --- | --- | --- | --- |
| `/` | `GET` | Public | — | Interactive Demo Playground UI |
| `/docs` | `GET` | Public | — | Interactive HTML API Reference |
| `/health` / `/api/health` | `GET` | Public | — | JSON service status and limits |
| `/api` / `/api/v1` | `GET` | Public | — | JSON API route directory & quick discovery |
| `/api/demo/challenge` | `GET` | Public | — | Issues `{ token, expiresAt, svgDataUri, imgbbServerConfigured }` (`Cache-Control: no-store`) |
| `/api/demo/process` | `POST` | Challenge + Honeypot | `DEMO_MAX_IMAGE_BYTES` (10 MB default) | Demo processing endpoint with rate limits |
| `POST /api/v1/process` (or `/`) | `POST` | `x-api-key` or `Authorization: Bearer` | `MAX_IMAGE_BYTES` (25 MB default) | Authenticated production processing API (non-POST returns `405`) |

### Input Rules (`base64` vs Direct `url`)
- Requests must provide **exactly one** of `base64` or `url` (`400 VALIDATION_ERROR` otherwise).
- `url` must point directly to a binary image (`http://` or `https://`). HTML landing/viewer pages fail magic-byte image decoding (`400 UNSUPPORTED_FORMAT`).
- On Vercel serverless deployments, request JSON bodies cannot exceed **4.5 MB**; send a direct image `url` when handling larger upstream images.

---

## 3. Request Schema (`POST /api/v1/process`)

### Top-Level Fields

| Field | Type | Required / Default | Notes |
| --- | --- | --- | --- |
| `base64` | `string` | Conditional (XOR `url`) | Raw base64 or `data:image/...;base64,...` URI. |
| `url` | `string` | Conditional (XOR `base64`) | Direct `http(s)` binary image URL (max 2048 chars). |
| `name` | `string` | Optional (`"processed"`) | 1–128 chars; sanitized (case-preserving, max `80` chars) + extension in `output.name` & `output.filename`. |
| `output` | `string` | Default `"base64"` | One of `"base64"`, `"imgbb"`, `"webhook"`. |
| `includeDataUri` | `boolean` | Default `false` | When `output: "base64"`, adds `output.dataUri`. |
| `format` | `string` | Default `"auto"` | `"auto"`, `"webp"`, `"avif"`, `"jxl"`, `"ico"`, `"jpeg"`, `"png"`, `"gif"`, `"tiff"`. |
| `mode` | `string` | Default `"auto"` | `"auto"` (smart optimization; honors `quality`, `resize`, and `targetSizeKb`) or `"manual"` (full encoder controls). |
| `quality` | `int` (`1–100`) | Format-tuned default | Top-level shorthand for `options.quality` (works in both `auto` & `manual` JSON and `form-data`). Must match `options.quality` if both supplied. |
| `targetSizeKb` | `number` (`> 0`) | Optional | Top-level shorthand for `options.targetSizeKb` (`10–95%` binary search, or `10–quality%` when `quality` is also set). |
| `resize` | `object` | Optional | Resize configuration (cannot be combined with `options.icoSizes`). |
| `options` | `object` | Optional | Encoder & format-specific settings. |
| `imgbb` | `object` | Optional (only when `output: "imgbb"`) | `{ apiKey?, expiration? }`. |
| `webhook` | `object` | Required when `output: "webhook"` | Custom endpoint upload configuration. |

### `resize` Object

- `scalePercent` (`1`–`400`): Proportional percentage scale; cannot be combined with explicit `width` or `height` if conflicting, or scales relative to source dimensions.
- `width` / `height` (`1`–`16384`): Explicit pixel target.
- `fit`: `"inside"` (default), `"cover"`, `"contain"`, `"fill"`, `"outside"`.
- `withoutEnlargement` (`boolean`, default `true`): Prevents upscaling unless explicitly `false`.

### `options` Object

| Option | Type / Range | Applicable Formats & Behavior |
| --- | --- | --- |
| `quality` | int `1–100` | Explicit quality `%` across JPEG, WebP, AVIF, JXL, PNG/ICO (auto-enables `palette: true` unless `lossless: true`), GIF (scales palette `colours`), and TIFF (uses `webp` compression unless `tiffCompression` / `lossless` set). Acts as ceiling when combined with `targetSizeKb`. |
| `targetSizeKb` | number `> 0` (`<= 100000`) | Iteratively tunes quality (`10–95%`, or `10–quality%` ceiling when `quality` is set) to meet KB budget (reported in `applied.targetSizeReached`). |
| `icoSizes` | `number[]` (1–6 ints, `1–256`) | Encodes multi-frame PNG-in-ICO favicon cleanly (valid only with `format: "ico"` and without `resize`). |
| `lossless` | boolean | Enables lossless compression (WebP, AVIF, PNG, JXL). |
| `nearLossless` | boolean | WebP near-lossless quantization mode. |
| `effort` | int `0–9` | Encoder CPU effort (WebP uses `6` up to 4 MP and `5` above; AVIF/JXL use `6` at &le;0.5 MP and `4` above; PNG/GIF default `7`). |
| `mozjpeg` / `progressive` | boolean | JPEG optimization & progressive scan (`default true`). |
| `chromaSubsampling` | `"4:2:0"` \| `"4:4:4"` | JPEG chroma subsampling mode. |
| `palette` / `colours` / `dither` | bool / `2–256` / `0–1` | PNG quantization (`adaptiveFiltering: false` when quantized) and GIF palette tuning. |
| `compressionLevel` | int `0–9` | PNG zlib compression level. |
| `alphaQuality` / `smartSubsample` / `webpPreset` | `0–100` / bool / enum | WebP alpha plane quality (defaults to `quality`, with `smartDeblock: true` for lossy / `minSize: true` for lossless), subsampling, and tuning preset (`default|photo|picture|drawing|icon|text`). |
| `tiffCompression` | `"lzw"` \| `"deflate"` \| `"jpeg"` \| `"webp"` | TIFF output codec. |
| `stripMetadata` / `autoOrient` | boolean | Strip EXIF/IPTC/XMP (`default true`), apply EXIF orientation (`default true`). |
| `background` | string | Hex / `rgb()` / `rgba()` / named color used when flattening alpha for opaque formats (`default "#ffffff"`). |

---

## 4. `.ico` & `.jxl` Format Details

### Windows Icon (`.ico`)
- Outputs a standard binary ICO container embedding lossless PNG frames (`image/x-icon`).
- If `options.icoSizes` is **omitted**, the processed image is automatically scaled with `fit: "inside"` and `withoutEnlargement: true` if width or height exceeds `256` px, producing a single-frame `.ico`.
- If `options.icoSizes` is **provided** (e.g. `[16, 32, 48, 64]`), each unique size renders a centered `N×N` transparent-padded PNG icon frame inside the multi-image `.ico` directory. Specifying `icoSizes` together with `resize` or non-`ico` `format` returns `400 VALIDATION_ERROR`.

### JPEG XL (`.jxl`)
- Encoded natively in JavaScript/Node using `@jsquash/jxl/encode.js` WebAssembly (`image/jxl`), working identically across standalone Node and serverless bundles.
- Supports `options.quality`, `options.lossless`, `options.effort` (0–9), `options.targetSizeKb`, and `auto` size comparisons.

---

## 5. Output Naming (`name` -> `output.name` & `output.filename`)

Passing `"name": "My Hero Banner!!"` produces:
- `output.name`: `"My-Hero-Banner"`
- `output.filename`: `"My-Hero-Banner.webp"` (extension matches resolved output format)

Behavior:
- Strips directory components (`/` and `\`), known file extensions, leading/trailing `[._-]+`, and unsafe punctuation; normalizes unsafe runs to hyphens; truncates base name to 80 characters and trims any trailing separator; falls back to `"processed"` if nothing valid remains.
- Used as the default `download` filename on `/`, passed as `name` to imgBB (`form.append('name', ...)`), and forwarded as filename/metadata to `webhook` targets.

---

## 6. `imgbb` Integration (`output: "imgbb"`)

Uploads the compressed/converted image via `POST https://api.imgbb.com/1/upload` (`multipart/form-data`, max **32 MiB** = `33,554,432` bytes).

- **API Key Resolution:** Uses request `imgbb.apiKey` first if supplied; otherwise reads server `IMGBB_API_KEY`. Validated **before** image fetch/decode/processing — if neither exists, immediately responds `503 IMGBB_NOT_CONFIGURED` without wasting CPU or bandwidth. Any error messages returned upstream automatically redact the API key before reaching the client.
- **Expiration / Never Expire:** Pass `imgbb.expiration` (`60`–`15552000` seconds) for auto-delete, or pass `0`, `null`, or `"never"` (or leave `IMGBB_DEFAULT_EXPIRATION` unset/0/`never` in `.env`) to omit `expiration` from the imgBB upload (`0`/`null`/`never` overrides any server-configured `IMGBB_DEFAULT_EXPIRATION`). Note: when `expiration` is omitted, imgBB falls back to your imgBB account settings default — ensure **"Auto delete image"** is set to **"Don't autodelete"** in your imgBB account settings (`15552000` seconds = 180 days is the max override accepted by imgBB's v1 API).
- **Response Shape:**

```json
{
  "ok": true,
  "input": { "format": "png", "width": 1200, "height": 800, "bytes": 420100, "hasAlpha": true },
  "output": {
    "type": "imgbb",
    "format": "webp",
    "mimeType": "image/webp",
    "name": "hero-banner",
    "filename": "hero-banner.webp",
    "width": 600,
    "height": 400,
    "bytes": 38420,
    "savingsPercent": 90.85,
    "hasAlpha": true,
    "url": "https://i.ibb.co/.../hero-banner.webp",
    "displayUrl": "https://i.ibb.co/.../hero-banner.webp",
    "viewerUrl": "https://ibb.co/...",
    "deleteUrl": "https://ibb.co/.../...",
    "imgbb": {
      "data": { "id": "...", "title": "...", "url_viewer": "...", "url": "...", "display_url": "...", "width": "600", "height": "400", "size": 38420, "time": 1733680000, "expiration": 3600, "image": {}, "thumb": {}, "medium": {}, "delete_url": "..." },
      "success": true,
      "status": 200
    }
  },
  "applied": { "mode": "auto", "pipeline": ["decode", "autoOrient", "encode:webp"], "sizeGuardTriggered": false, "params": {} }
}
```

---

## 7. Custom Authenticated Endpoint Upload (`output: "webhook"`)

Allows your server pipeline to upload the processed image directly to a third-party storage bucket, CMS media API, or private backend endpoint while attaching authentication headers and/or session cookies.

### Configuration (`webhook` object)

| Property | Type | Default | Description |
| --- | --- | --- | --- |
| `url` | `string` (required) | — | Public `http://` or `https://` endpoint URL. Checked against SSRF IP blocks; redirects are disabled (`allowRedirects: false`). |
| `payloadFormat` | `"multipart"` \| `"binary"` \| `"json"` | `"multipart"` | Request body wire format (details below). |
| `method` | `"POST"` \| `"PUT"` | `"PUT"` for `binary`, else `"POST"` | HTTP method sent to `webhook.url`. |
| `fileFieldName` | `string` | `"file"` | Multipart form part name carrying the image file (`multipart` only). |
| `extraFields` | `Record<string, string>` (&le;20) | — | Extra key/value string fields included in `multipart` form or merged into `json` payload. |
| `headers` | `Record<string, string>` (&le;30) | — | Custom HTTP headers (names match `^[A-Za-z0-9-]+$`; values printable ASCII/tab only, control chars rejected). |
| `cookie` | `string` (&le;4096) | — | Raw `Cookie` header string (printable ASCII/tab only; merged cleanly if `headers` also sets `Cookie`). |
| `timeoutMs` | int `1000–30000` | `15000` | Upstream socket timeout in milliseconds. |

### Payload Formats Explained

1. **`"multipart"` (default):**
   - Sends `Content-Type: multipart/form-data; boundary=...` (cannot be overridden by `webhook.headers`, otherwise `400 FORBIDDEN_HEADER`).
   - Appends every key from `extraFields` (skipping any key equal to `fileFieldName`), then appends the image Blob under `fileFieldName` with filename `output.filename` and MIME type `output.mimeType`.
2. **`"binary"`:**
   - Sends the raw encoded `Buffer` directly as the HTTP body (ideal for S3/R2/GCS signed URLs or raw upload APIs).
   - Sets default `Content-Type: <output.mimeType>` (can be overridden) and `X-Image-Filename: <output.filename>` (unless already provided).
   - Defaults `method` to `"PUT"` if omitted.
3. **`"json"`:**
   - Sends `Content-Type: application/json` with `{ ...extraFields, name, filename, format, mimeType, bytes, width, height, base64 }`.

### Header Security Restrictions
The following hop-by-hop and host headers are rejected with `400 FORBIDDEN_HEADER`:
`host`, `content-length`, `transfer-encoding`, `connection`, `upgrade`, `keep-alive`, `proxy-connection`.

### Webhook Response Object (`output.webhook`)
On HTTP `2xx` (`res.ok`; all `3xx` redirects fail with `502 WEBHOOK_REDIRECT_BLOCKED`):
```json
{
  "type": "webhook",
  "format": "webp",
  "mimeType": "image/webp",
  "name": "avatar",
  "filename": "avatar.webp",
  "width": 512,
  "height": 512,
  "bytes": 18240,
  "savingsPercent": 72.1,
  "hasAlpha": true,
  "webhook": {
    "url": "https://api.example.com/upload",
    "method": "POST",
    "payloadFormat": "multipart",
    "status": 201,
    "contentType": "application/json",
    "truncated": false,
    "body": { "uploadedId": "img_987" }
  }
}
```
- Captures up to **16 KB (`16,384` bytes)** of the upstream response body (`truncated: true` if larger) and automatically parses JSON when the upstream `content-type` includes `json`.
- If the upstream endpoint responds with HTTP `>= 400`, API returns `502 WEBHOOK_UPSTREAM_ERROR` with `error.details: { targetStatus, targetBody }`. If it responds with a redirect (`3xx`), API returns `502 WEBHOOK_REDIRECT_BLOCKED`.

---

## 8. Environment Variables & Production Hardening

| Variable | Dev Default | Production Requirement |
| --- | --- | --- |
| `NODE_ENV` | `development` | Set `"production"`. |
| `PORT` | `3000` | Listening port. |
| `API_KEYS` | `[]` | **Required** non-empty comma-separated secret keys. |
| `CHALLENGE_SECRET` | Random 32 bytes | **Required** `>= 16` char secret so multi-instance serverless challenge verification stays stateless. |
| `MAX_IMAGE_BYTES` | `26214400` | Positive integer bytes limit for `/api/v1/process`. |
| `DEMO_MAX_IMAGE_BYTES` | `10485760` | Positive integer bytes limit for `/api/demo/process`. |
| `MAX_INPUT_PIXELS` | `64000000` | Maximum `width * height` pixels accepted for decode. |
| `IMGBB_API_KEY` | `undefined` | Server-side imgBB API key used when `imgbb.apiKey` is omitted. |
| `IMGBB_DEFAULT_EXPIRATION` | `undefined` | Optional default imgBB expiration clamped to `60–15552000`. |

---

## 9. Complete Error Reference

| HTTP | `error.code` | Cause |
| --- | --- | --- |
| `400` | `INVALID_JSON` | Malformed JSON body. |
| `400` | `VALIDATION_ERROR` | Schema failure (`base64` XOR `url`, invalid `icoSizes`+`resize`, missing `webhook`, etc.). |
| `400` | `INVALID_BASE64` | Corrupted or empty base64 payload. |
| `400` | `INVALID_URL` / `SSRF_BLOCKED` / `DNS_LOOKUP_FAILED` / `TOO_MANY_REDIRECTS` | Unsafe, private IP, non-http(s), unresolvable, or redirect-loop URL. |
| `400` | `INVALID_HEADER` / `FORBIDDEN_HEADER` | Control characters in header/cookie or forbidden hop-by-hop/Content-Type header on `webhook`. |
| `400` | `PIXEL_LIMIT_EXCEEDED` / `UNSUPPORTED_FORMAT` / `INVALID_OPTION` | Source exceeds `MAX_INPUT_PIXELS` or incompatible image/format option. |
| `401` | `UNAUTHORIZED` | Missing or invalid `x-api-key` / `Authorization: Bearer` header. |
| `403` | `CHALLENGE_*` | Failed, replayed, expired, or honeypot-tripped demo puzzle. |
| `413` | `PAYLOAD_TOO_LARGE` | Request, fetched image, or imgBB upload (`> 32 MiB`) exceeds byte limit. |
| `422` | `INVALID_IMAGE` / `IMGBB_UPLOAD_FAILED` | HTML page instead of image, corrupt binary, or imgBB 4xx rejection. |
| `429` | `CHALLENGE_RATE_LIMITED` | Too many demo submissions from same IP within window. |
| `502` | `FETCH_FAILED` / `UPSTREAM_ERROR` / `IMGBB_UPLOAD_FAILED` / `WEBHOOK_REDIRECT_BLOCKED` / `WEBHOOK_UPSTREAM_ERROR` | Upstream network failure, redirect from webhook target, or `>= 400` response. |
| `503` | `SERVICE_UNAVAILABLE` / `IMGBB_NOT_CONFIGURED` | Missing `API_KEYS` or missing `IMGBB_API_KEY`. |
| `504` | `FETCH_TIMEOUT` | Upstream image fetch, imgBB upload (20s), or webhook request timed out. |

---

## 10. Postman Setup & Troubleshooting

1. **Method & URL:** Select **`POST`** and enter `http://localhost:3000/api/v1/process` (`http://` locally, not `https://`).
2. **Headers Tab:**
   - `x-api-key: <your key from .env API_KEYS>` (or `Authorization: Bearer <key>`)
   - `Content-Type: application/json` (when sending raw JSON; Postman sets `multipart/form-data` automatically when choosing `form-data`).
3. **Body Tab — Option A (`raw` -> `JSON`):**
   ```json
   {
     "url": "https://example.com/photo.png",
     "name": "optimized-banner",
     "mode": "auto",
     "resize": { "scalePercent": 50 },
     "options": { "targetSizeKb": 120 },
     "output": "imgbb",
     "imgbb": {
       "apiKey": "OPTIONAL_CALLER_OWN_IMGBB_KEY",
       "expiration": 0
     }
   }
   ```
   *(Set `"expiration": 0` / `null` / `"never"` for permanent **never-expire** imgBB storage.)*
4. **Body Tab — Option B (`form-data` direct file upload):**
   Upload a binary image under key `file` (or `image`) plus optional text fields (`name`, `format`, `mode`, `quality`, `targetSizeKb`, `output`, and JSON strings for `resize`, `options`, `imgbb`, `webhook`).
5. **Common Postman Errors:**
   - **`400 Bad Request` (e.g., `HTTP_PARSE_ERROR`, `BAD_REQUEST`, `INVALID_JSON`, `VALIDATION_ERROR`):** Standalone server (`src/local-server.ts`) emits structured JSON instead of blank 400 responses. Verify `http://` (not `https://`), no spaces/backslashes in URLs, valid header values without newlines, or `form-data` vs valid JSON. Formats also accept `"jpg"`/`"tif"` aliases and base64url characters.
   - **`404 Not Found` / `405 METHOD_NOT_ALLOWED`:** Switch request method from `GET` to **`POST`**.
   - **`503 SERVICE_UNAVAILABLE` / `503 IMGBB_NOT_CONFIGURED`:** Save `.env` at project root and restart local server (`npm run dev` or `npm run build && npm start`), or pass your own `imgbb.apiKey`.
   - **`401 UNAUTHORIZED`:** Match `.env` `API_KEYS`.

---

## 11. End-to-End Usage Examples

### cURL — Convert to `.jxl` & Host on imgBB

```bash
curl -X POST https://your-host.vercel.app/api/v1/process \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "url": "https://example.com/photo.png",
    "name": "hero-jxl",
    "format": "jxl",
    "output": "imgbb",
    "imgbb": { "expiration": 3600 },
    "options": { "quality": 80, "effort": 6 }
  }'
```

### cURL — Generate Multi-Size `.ico` & Push to Authenticated Webhook

```bash
curl -X POST https://your-host.vercel.app/api/v1/process \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "base64": "iVBORw0KGgoAAAANSUhEUg...",
    "name": "app-favicon",
    "format": "ico",
    "options": { "icoSizes": [16, 32, 48] },
    "output": "webhook",
    "webhook": {
      "url": "https://api.example.com/uploads/icon",
      "method": "POST",
      "payloadFormat": "multipart",
      "fileFieldName": "file",
      "headers": { "Authorization": "Bearer YOUR_TARGET_TOKEN" },
      "cookie": "session=abc123; csrf=xyz",
      "extraFields": { "environment": "prod" }
    }
  }'
```

### Node.js (`fetch`) — Scaled Resize + `targetSizeKb`

```ts
const res = await fetch('https://your-host.vercel.app/api/v1/process', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': process.env.API_KEY!,
  },
  body: JSON.stringify({
    url: 'https://example.com/large-asset.png',
    name: 'card-thumb',
    format: 'webp',
    mode: 'manual',
    resize: { scalePercent: 50 },
    options: { targetSizeKb: 120 },
  }),
});
const payload = await res.json();
console.log(payload.output.filename, payload.output.bytes, payload.output.savingsPercent);
```

