# Design Spec: Advanced Image Converter, Resizer & Compressor API

**Date:** 2026-12-08  
**Selected Approach:** Option 1 — TypeScript + Node.js (`Hono`) + `sharp` (`libvips`) + lightweight `.jxl`/`.bmp`/`.ico` decoders  
**Size Classification:** Project (greenfield API, processing pipeline, dual transport, stateless human-gated UI, and docs)

---

## 1. Intent & Why

Build a lean, self-contained image processing service for internal projects that accepts an image via `base64` or `url` (including `tmpfiles.org`), performs **single-pass** orientation, resizing, format conversion, and advanced/auto-tuned compression, and returns either `base64` or a `tmpfiles.org` link.

It also exposes:
- **`/`**: A manual playground UI gated for real human visitors (no external CAPTCHA APIs, no database).
- **`/docs`**: Full API documentation with interactive/copyable request examples.

It must deploy cleanly on **Vercel free tier (Hobby)** today and migrate to a paid Node.js/Docker server later via environment variables alone—with zero database and zero external auth services.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Dual Input (`base64` or `url`):** Accept raw/data-URI `base64` or an `http(s)` image URL; automatically rewrite `tmpfiles.org/{id}/{name}` share links into direct download URLs (`tmpfiles.org/dl/{id}/{name}`).
- **Dual Output (`base64` or `tmpfiles`):** Caller chooses `base64` JSON response or automatic upload to `https://tmpfiles.org/api/v1/upload` (configurable `expireSeconds` `60..172800`, default `3600`), bypassing Vercel's 4.5 MB payload limit on both sides.
- **Wide Format Coverage:**
  - **Decode (Input):** `jpeg`/`jpg`, `png`, `webp`, `avif`, `gif`, `tiff`, `svg` (rasterized), `heif`/`heic` (where supported by `libvips` binary), plus `.bmp`, `.ico`, `.jxl`.
  - **Encode (Output):** `jpeg`, `png`, `webp`, `avif`, `gif` (single-frame), `tiff`, plus `"auto"` format selection.
- **Optimal Single-Pass Pipeline:** Validate → Decode → EXIF Auto-Orient → Resize (`scalePercent` or pixel `width`/`height`/`fit`) → Flatten alpha (only when targeting non-alpha format like `jpeg`) → Single-pass Encode/Compress → Metadata control → No-bloat guard.
- **Auto-Optimize Mode (Default):** Automatically inspects image properties (`hasAlpha`, dimensions, input format, byte size) and chooses perceptually strong compression settings with minimal user parameters.
- **Full Manual Compression & Transparency Controls:** Expose format-specific encoders (`mozjpeg`, progressive, chroma subsampling, PNG `palette` quantization, WebP `alphaQuality`/`nearLossless`, AVIF `effort`, `targetSizeKb` quality search, metadata strip/keep, transparency flatten background).
- **Zero-DB Security:** Constant-time API key auth on `/api/v1/*` with allowlisted `CORS_ORIGINS` support (and zero API keys ever shipped to `/`), SSRF-hardened URL fetching, decompression-bomb pixel cap, and stateless HMAC-signed SVG challenge + honeypot + warm-instance burst limits on `/`.

### Non-Goals (Explicitly Skipped per Ponytail)
- No database, Redis, user accounts, signup, or API key management dashboard.
- No external CAPTCHA services (Cloudflare Turnstile, reCAPTCHA, hCaptcha).
- No batch/multi-image ZIP endpoints, filters/watermarks/blur, vector `.svg` output, `.bmp`/`.ico` output encoders, camera RAW formats, or animated multi-frame GIF re-encoding.

### Anti-Goals
- Never double-compress (compressing in input format then decoding again to convert).
- Never hardcode a tiny 3 MB cap in application logic that prevents scaling up on a paid server later.
- Never inflate output size in `auto` mode when neither format conversion nor resizing was requested.
- Never fetch arbitrary URLs without blocking private/loopback/link-local/metadata IPs (SSRF).

---

## 3. Environment & Hosting Constraints

- **Vercel Free Tier (Hobby):**
  - Standard **4.5 MB** HTTP request and response payload cap on serverless functions. Callers sending/receiving `> ~3.2 MB` raw images must use `url` input and/or `output: "tmpfiles"` on Vercel; paid servers can pass larger `base64` payloads up to `MAX_IMAGE_BYTES`.
  - Node.js serverless bundle limit (250 MB uncompressed) and execution timeout (10s–60s). `sharp` (`~15-20 MB` Linux x64 binaries) + `@jsquash/jxl` WASM + `bmp-js` + `decode-ico` stay well under 250 MB, though heavy AVIF/JXL encoding on huge images can hit free-tier CPU timeouts.
  - Ephemeral filesystem & memory: in-memory replay/rate-limit structures persist only across warm container invocations, so stateless cryptographic verification carries primary bot protection.
  - Vercel packaging: `vercel.json` must explicitly include `node_modules/sharp/**/*`, `node_modules/@img/**/*`, and `@jsquash/jxl` `.wasm` assets so Vercel's file tracer doesn't drop dynamic binaries or WASM when deployed from Windows or CI.
- **Configurable Limits (Env Vars):**
  - `API_KEYS`: Comma-separated secret keys for `/api/v1/*` (required in production).
  - `CORS_ORIGINS`: Optional comma-separated allowlist of trusted browser origins for `/api/v1/*` (e.g., `https://app.example.com`). Empty by default (server-to-server only; no cross-origin headers emitted, never `*`).
  - `CHALLENGE_SECRET`: Secret for HMAC-signing `/` demo human challenges (required in production; ephemeral random fallback allowed only when `NODE_ENV !== 'production'`).
  - `MAX_IMAGE_BYTES`: Default `26214400` (`25 MB`) for URL downloads and non-Vercel `base64` inputs.
  - `DEMO_MAX_IMAGE_BYTES`: Default `10485760` (`10 MB`) for public `/` demo protection.
  - `MAX_INPUT_PIXELS`: Default `64000000` (`64 MP`) decompression-bomb protection (`sharp` `limitInputPixels`).
  - `TMPFILES_DEFAULT_EXPIRE`: Default `3600` seconds (clamped `60..172800`).
  - `PORT`: Default `3000` when running standalone Node server (`@hono/node-server`).

---

## 4. Approaches Considered

1. **Chosen — TypeScript + Node.js (`Hono`) + `sharp` (`libvips`) + `@jsquash/jxl` / `bmp-js` / `decode-ico`:**
   - *Pros:* Best compression quality-per-KB (`mozjpeg`, `libimagequant` PNG palette with alpha, WebP `alphaQuality`, AVIF, SVG rasterization) in one C++ streaming pipeline; minimal codebase with static HTML UI/docs (zero React/Next build overhead); deploys to Vercel Node Serverless and runs identically via `@hono/node-server` / Docker on a paid VPS.
   - *Tradeoffs:* Needs explicit `vercel.json` `includeFiles` and Linux x64 binary handling for `sharp` + `.wasm`; JXL uses WASM decoding.
2. **Rejected — TypeScript + `Next.js` (App Router) + `sharp`:**
   - Same image engine and smooth `outputFileTracingIncludes`, but React + Next.js build machinery is unnecessary bloat for one API and two static pages.
3. **Rejected — Python (`FastAPI`) + `Pillow 11` + `pillow-jxl-plugin` + `imagequant`:**
   - Native `.bmp`/`.ico`/`.jxl` decoding, but lacks `mozjpeg`, lacks serverless-safe SVG input (`libcairo2`), risks C-wheel compatibility issues on Vercel Python, and buffers full uncompressed frames in RAM.

---

## 5. Architecture & Component Design

### Directory Structure
```text
image-conv-comp/
├── public/
│   ├── index.html          # Manual playground UI (/)
│   ├── docs.html           # Complete API reference (/docs)
│   ├── app.js              # Client logic for / (challenge, upload/URL, preview, copy)
│   └── styles.css          # Minimal shared CSS for / and /docs
├── src/
│   ├── index.ts            # Vercel serverless entrypoint (default export Hono app)
│   ├── server.ts           # Standalone Node.js server (@hono/node-server + static files)
│   ├── app.ts              # Hono routes, middleware, validation & error formatting
│   ├── lib/
│   │   ├── env.ts          # Env validation & limit constants
│   │   ├── auth.ts         # Constant-time API key auth + HMAC human challenge + warm replay/burst guard
│   │   ├── fetch-image.ts  # tmpfiles /dl/ rewriter + SSRF-safe HTTP(S) image fetcher
│   │   ├── decode.ts       # Magic-byte detection + BMP/ICO/JXL pre-decoders -> sharp instance
│   │   ├── pipeline.ts     # Single-pass resize -> flatten -> auto/manual compress + targetSizeKb
│   │   └── tmpfiles.ts     # Upload processed buffer to tmpfiles.org/api/v1/upload
├── tests/                  # Vitest suite using sharp-generated fixtures
├── package.json
├── tsconfig.json
└── vercel.json
```

### Routes
- `GET /` — Serves manual web UI (`public/index.html` via Vercel CDN or `serveStatic` locally).
- `GET /docs` — Serves API documentation (`public/docs.html`).
- `GET /health` — Public health check returning `{ ok: true, limits: { maxImageBytes, demoMaxImageBytes, maxInputPixels } }`.
- `POST /api/v1/process` — Authenticated API endpoint (`x-api-key` or `Authorization: Bearer`). Uses `MAX_IMAGE_BYTES`.
- `GET /api/demo/challenge` — Generates stateless HMAC-signed inline SVG challenge (`{ token, expiresAt, svgDataUri }`, `Cache-Control: no-store`).
- `POST /api/demo/process` — Public homepage demo endpoint gated by valid challenge token + answer + empty honeypot + warm burst limiter. Uses `DEMO_MAX_IMAGE_BYTES`.

---

## 6. Processing Pipeline & Contracts

### Request Schema (`POST /api/v1/process`)
Validated with `zod` (returning HTTP `400` with field-level details on invalid input):
```json
{
  "base64": "optional raw base64 or data:image/...;base64,...",
  "url": "optional http(s) URL (mutually exclusive with base64)",
  "output": "base64 | tmpfiles (default: base64)",
  "expireSeconds": 3600,
  "includeDataUri": false,
  "format": "auto | jpeg | png | webp | avif | gif | tiff (default: auto)",
  "mode": "auto | manual (default: auto)",
  "resize": {
    "scalePercent": 50,
    "width": 1200,
    "height": 800,
    "fit": "inside | cover | contain | fill | outside (default: inside)",
    "withoutEnlargement": true
  },
  "options": {
    "quality": 82,
    "targetSizeKb": 150,
    "lossless": false,
    "nearLossless": false,
    "effort": 4,
    "mozjpeg": true,
    "progressive": true,
    "chromaSubsampling": "4:2:0 | 4:4:4",
    "palette": true,
    "colours": 256,
    "compressionLevel": 9,
    "dither": 1.0,
    "alphaQuality": 90,
    "smartSubsample": true,
    "webpPreset": "default | photo | picture | drawing | icon | text",
    "tiffCompression": "lzw | deflate | jpeg | webp",
    "stripMetadata": true,
    "autoOrient": true,
    "background": "#ffffff"
  }
}
```
Validation rules:
- Exactly one of `base64` or `url` must be provided.
- In `resize`: `scalePercent` (`1..400`) is mutually exclusive with pixel `width`/`height`. `width`/`height` bounded (`1..16384`).
- `expireSeconds` clamped/validated `60..172800` (only used when `output === "tmpfiles"`).

### Response Schema (`200 OK`)
```json
{
  "ok": true,
  "input": {
    "format": "png",
    "width": 2000,
    "height": 1500,
    "bytes": 1240500,
    "hasAlpha": true
  },
  "output": {
    "type": "base64",
    "format": "webp",
    "mimeType": "image/webp",
    "width": 1000,
    "height": 750,
    "bytes": 142310,
    "savingsPercent": 88.53,
    "hasAlpha": true,
    "base64": "...",
    "dataUri": "only included when includeDataUri: true"
  },
  "applied": {
    "mode": "auto",
    "pipeline": ["decode", "autoOrient", "resize", "encode:webp"],
    "sizeGuardTriggered": false,
    "params": {}
  }
}
```
When `output === "tmpfiles"`, `output` replaces `base64`/`dataUri` with `{ type: "tmpfiles", url, directUrl, expiresInSeconds, ... }`.

### Single-Pass Pipeline Execution Order
1. **Input Acquisition & Size Check:**
   - If `base64`: strip optional `data:image/...;base64,` prefix, validate base64 syntax/decoded byte length `<= limitBytes`.
   - If `url`: normalize `https://tmpfiles.org/<id>/<name>` → `https://tmpfiles.org/dl/<id>/<name>`; validate URL & resolve DNS, reject private/loopback/link-local/metadata/reserved IPs; fetch with manual redirect re-validation (max 3 hops), 10s timeout, and streaming byte cap `<= limitBytes`.
2. **Pre-Decode (Magic Bytes):**
   - Inspect first bytes (`Buffer`) rather than trusting filename/Content-Type:
     - **BMP** (`42 4D`): decode via `bmp-js` (`ABGR` buffer → reorder channels to `RGBA`), feed `{ raw: { width, height, channels: 4 } }` to `sharp`.
     - **ICO** (`00 00 01 00`): parse layers via `decode-ico`, pick highest-resolution layer (`width * height`, tie-break `bpp`); if layer `type === 'png'` pass PNG buffer straight to `sharp`, else pass raw RGBA buffer to `sharp`.
     - **JXL** (`FF 0A` codestream or `00 00 00 0C 4A 58 4C 20 0D 0A 87 0A` ISOBMFF box): decode via `@jsquash/jxl` WASM to `ImageData` (`RGBA`), feed `{ raw: { width, height, channels: 4 } }` to `sharp`.
     - **All other formats** (`JPEG`, `PNG`, `WebP`, `AVIF`, `GIF`, `TIFF`, `SVG`, `HEIF`): pass buffer straight to `sharp(buf, { limitInputPixels, failOn: 'truncated' })`.
3. **Inspect Metadata & EXIF Auto-Orient:**
   - Read metadata (`format`, `width`, `height`, `hasAlpha`, `orientation`, `isProgressive`, `space`).
   - Apply `.rotate()` early (unless `autoOrient: false`) so portrait/rotated images get normalized dimensions before resizing.
4. **Resize (Optional):**
   - Compute post-orientation dimensions; if `scalePercent` is set, compute `Math.max(1, Math.round(dim * scalePercent / 100))` for width & height (note: if `scalePercent > 100`, allow enlargement even when default `withoutEnlargement` is true!).
   - Otherwise apply `width` / `height` / `fit` / `withoutEnlargement` in `sharp.resize(...)`.
5. **Alpha / Transparency Handling:**
   - Alpha-capable outputs (`png`, `webp`, `avif`, `gif`, `tiff`): preserve alpha natively.
   - Non-alpha output (`jpeg`): if `hasAlpha`, apply `.flatten({ background: options.background ?? '#ffffff' })`.
6. **Target Format & Compression Strategy (Single Final Encode):**
   - **`mode === "auto"` (default):**
     - Uses smart encoder defaults as a base, and **merges any explicitly supplied `options` overrides** on top (Builder call: avoids rejecting requests that pass `{ quality: 65 }` while keeping `mode: "auto"`).
     - If `format === "auto"`: default candidate is `"webp"` (fast, universal, alpha-capable, high savings). **Size-first fallback (Builder call):** if `!resized` and `inputFormat` is already an encodable output format (`jpeg`, `png`, `webp`, `avif`, `gif`, `tiff`) and the encoded WebP output is larger than `inputBuffer.length`, fall back to keeping/optimizing `inputFormat` instead of inflating file size.
     - Apply tuned encoder defaults (overridable by explicit `options`):
       - `jpeg`: `mozjpeg: true`, `progressive: true`, `quality: pixels > 4_000_000 ? 78 : 82`, `chromaSubsampling: '4:2:0'`
       - `png`: if `hasAlpha` or palette candidate, `palette: true, quality: 88, compressionLevel: 9, adaptiveFiltering: true, effort: 7` (fallback to lossless `palette: false, compressionLevel: 9` if palette output is larger)
       - `webp`: `quality: 82`, `alphaQuality: 90`, `smartSubsample: true`, `effort: 4`
       - `avif`: `quality: 58`, `effort: 4`, `chromaSubsampling: '4:2:0'`
       - `gif`: `effort: 7`, `colours: 256`, `dither: 1.0`
       - `tiff`: `compression: hasAlpha ? 'lzw' : 'webp'`, `quality: 82`
     - **No-Bloat Guard & Privacy/Orientation Precedence (Builder call):** Skipped if caller explicitly passed `lossless: true` or `quality >= 95`. Otherwise, if `!resized`, `targetFormat === inputFormat` (or `format === "auto"` kept `inputFormat`), and `encoded.length >= inputBuffer.length`: allow raw `inputBuffer` passthrough **only when** `(!autoOrient || (metadata.orientation ?? 1) <= 1)` AND `(!stripMetadata || (!metadata.exif && !metadata.xmp && !metadata.iptc))`. If EXIF orientation needed correction or sensitive metadata existed under `stripMetadata: true`, return the processed/stripped buffer so orientation and privacy guarantees never break silently.
   - **`mode === "manual"`:**
     - Apply user-supplied options directly on the chosen target format (defaulting `format === "auto"` to keep input format if encodable, else `"webp"`). No-Bloat Guard does not run in `manual` mode.
   - **`targetSizeKb` Binary Search (Both Modes when provided):**
     - Supported for `jpeg`, `webp`, `avif`, and `png` (with `palette: true`).
     - Binary search `quality` in `[25..95]` (up to 6 steps) to find the highest quality whose output is `<= targetSizeKb * 1024`; if even quality `25` exceeds `targetSizeKb`, return quality `25` result with `targetSizeReached: false` metadata flag (or `applied.params`).
7. **Metadata Control:**
   - Default `stripMetadata: true` (`sharp` strips EXIF/ICC/XMP by default unless `.keepMetadata()` is called). When `stripMetadata: false`, call `.keepMetadata()`.

---

## 7. Security Model (Zero DB, Zero External APIs)

1. **API Authentication & Cross-Origin Access (`/api/v1/*`):**
   - Compare provided `x-api-key` or `Authorization: Bearer <token>` against `API_KEYS` entries by SHA-256 hashing both sides and using `crypto.timingSafeEqual`.
   - Return `401` on missing/invalid key, `503` if `API_KEYS` is not configured in production.
   - **Zero Key Leakage on `/`:** Never embed, serve, or pass any `API_KEYS` value to `public/` assets or `/api/demo/*`. The homepage demo exclusively uses `/api/demo/challenge` + `/api/demo/process`.
   - **Allowlisted CORS (`CORS_ORIGINS`):** Handle `OPTIONS` preflight and emit `Access-Control-Allow-Origin` **only** when the request `Origin` matches an explicit entry in `CORS_ORIGINS` (with `Vary: Origin`, allowing `Content-Type`, `x-api-key`, `Authorization`). Never emit `*`. Cross-origin browser callers should only use trusted internal origins or a server proxy so API keys are not exposed publicly.
2. **SSRF Protection (`fetch-image.ts`):**
   - Only `http:` and `https:` URLs allowed; reject embedded credentials (`user:pass@host`).
   - Resolve hostname with `dns.lookup(..., { all: true })` and verify *every* returned IPv4/IPv6 address is public (reject loopback, RFC1918, link-local `169.254.0.0/16`, `fc00::/7`, `fe80::/10`, `::1`, `0.0.0.0/8`, `100.64.0.0/10`, multicast).
   - Connect using the validated IP / `undici` lookup hook to prevent DNS-rebinding TOCTOU, disable automatic redirects and manually re-validate redirect targets (max 3 hops).
   - Stream response and abort immediately if bytes exceed `limitBytes`.
3. **Homepage Human Gate (`/api/demo/challenge` & `/api/demo/process`):**
   - **Challenge (`GET /api/demo/challenge`):** Generate a 5-character alphanumeric or simple 2-digit arithmetic puzzle rendered as a pure inline SVG with randomized curves, character rotation/jitter, and decoy shapes (no native canvas/font dependency). Sign payload `{ id, answerHash, exp }` using `HMAC-SHA256(CHALLENGE_SECRET)`.
   - **Verify (`POST /api/demo/process`):** Require valid HMAC signature, unexpired `exp` (90s TTL), matching user answer (case-insensitive constant-time compare), empty hidden `honeypot` field, and warm-instance `usedChallengeIds` Set check (blocking token replay within same warm container) + warm-instance per-IP burst limiter (e.g., 10 requests / minute).
4. **Payload & Response Safety:**
   - Reject oversized request Content-Length early (`413`) before buffering JSON.
   - Generic sanitized error messages to clients (`4xx`/`5xx`) without leaking stack traces or internal IPs.

---

## 8. Left to the Builder

- Exact visual styling, layout, and UX polish of `public/index.html` and `public/docs.html` (responsive drag-and-drop uploader, Auto vs Manual option panels, live challenge refresh, before/after byte/dimensions comparison, copyable `base64` / `tmpfiles` URL, and `/docs` interactive examples for `curl`, JS `fetch`, and Python `requests`).
- Exact `vercel.json` function tracing paths & build verification script (`npm run typecheck`, `npm test`, bundle check for `@img/sharp-*` & `@jsquash/jxl` WASM).
- Exact unit/integration tests covering BMP, ICO, JXL, SVG, transparent PNG/WebP/AVIF, JPEG flatten, percentage & pixel resize, `targetSizeKb`, auto-optimize size-guard, SSRF private-IP blocking, API key auth, and human challenge replay/expiry.
