# Image Studio — Image Compressor, Resizer & Delivery API

Production-ready TypeScript image optimization service and interactive web playground built with **Hono**, **Sharp**, and **@jsquash/jxl** (WASM). Supports input decoding across **JPEG, PNG, WebP, AVIF, GIF, TIFF, SVG, HEIF/HEIC, BMP, ICO, and JXL**, output encoding to **WebP, AVIF, JPEG, PNG, GIF, TIFF, ICO, and JXL**, custom output file naming, **imgBB CDN uploads** returning the full official imgBB JSON payload, and **custom authenticated webhook uploads** with user-defined headers and cookies.

---

## Features

- **Smart Auto & Manual Modes:** Automatically picks a compact output format/quality (`format: "auto"`) with a built-in size guard, or gives granular control over `resize` (`scalePercent`, `width`, `height`, `fit`, `withoutEnlargement`), `quality`, `targetSizeKb`, `effort`, `lossless`, `mozjpeg`, `palette`, `tiffCompression`, `icoSizes`, and metadata stripping.
- **New Output Formats (`.ico` & `.jxl`):**
  - **`.ico`**: PNG-in-ICO packer that auto-fits oversized images into <= 256×256 frames, or encodes multi-resolution favicons via `options.icoSizes` (e.g. `[16, 32, 48]`).
  - **`.jxl`**: JPEG XL encoding powered by `@jsquash/jxl/encode.js` (WASM) with `quality`, `lossless`, `effort` (0–9), and `targetSizeKb` support.
- **Custom Output Naming (`name`):** Set an optional `name` (case-preserving, sanitized automatically to max 80 chars into `output.name` and `output.filename`) reused for local downloads, imgBB's `name` field, and webhook filenames/metadata.
- **Three Delivery Modes (`output`):**
  - `base64`: Returns base64 string (and optional `dataUri`) plus direct download & preview on `/`.
  - `imgbb`: Uploads processed images up to **32 MiB** (`IMGBB_MAX_BYTES = 33554432`) via `POST https://api.imgbb.com/1/upload`, returning convenience links (`url`, `displayUrl`, `viewerUrl`, `deleteUrl`) **plus the complete official imgBB JSON response verbatim in `output.imgbb`**.
  - `webhook`: Uploads the processed image directly to any custom `http(s)://` endpoint via `multipart`, raw `binary`, or `json` payload formats with custom HTTP `headers` and `cookie` support.
- **Security Hardened:**
  - Private API endpoints (`/api/v1/process`) require `x-api-key` or `Authorization: Bearer`.
  - Homepage demo (`/`) never sees `API_KEYS` or server `IMGBB_API_KEY`; protected instead by an HMAC-signed SVG math puzzle, honeypot field, and per-IP rate limiting (`/api/demo/challenge` + `/api/demo/process`).
  - Strict CORS allowlist (`CORS_ORIGINS`, wildcard `*` rejected) and SSRF DNS/IP validation (`allowRedirects: false` for webhook targets; magic-byte image validation on `url` inputs so HTML viewer pages are rejected).

---

## Quick Start

```bash
npm install
cp .env.example .env
# Edit .env and configure API_KEYS, CHALLENGE_SECRET, and IMGBB_API_KEY
npm run dev
```

Visit:
- Playground UI: `http://localhost:3000/`
- Interactive HTML Docs: `http://localhost:3000/docs`
- Detailed Markdown Guide: [DOC.md](DOC.md)

### Scripts

```bash
npm run dev        # Start TypeScript watcher (src/server.ts)
npm run typecheck  # Run tsc --noEmit
npm run build      # Compile TypeScript to dist/
npm start          # Run production Node server (node dist/server.js)
npm test           # Run full Vitest suite (vitest run)
```

---

## Environment Variables

See [.env.example](.env.example) for the complete template:

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | Recommended | `development` | Set `production` in deployed environments. |
| `PORT` | No | `3000` | HTTP server port for `src/server.ts`. |
| `API_KEYS` | Yes (prod) | — | Comma-separated secret API keys for `POST /api/v1/process`. |
| `CORS_ORIGINS` | No | `[]` | Comma-separated allowed browser origins (no `*`). |
| `CHALLENGE_SECRET` | Yes (prod) | Random in dev | HMAC secret (`>= 16` chars in prod) for demo puzzles. |
| `MAX_IMAGE_BYTES` | No | `26214400` (25 MB) | Max input bytes for `/api/v1/process`. |
| `DEMO_MAX_IMAGE_BYTES` | No | `10485760` (10 MB) | Max input bytes for `/api/demo/process`. |
| `MAX_INPUT_PIXELS` | No | `64000000` (64 MP) | Decompression-bomb input pixel guard. |
| `IMGBB_API_KEY` | For `imgbb` | — | Default server imgBB key (never exposed to browser clients). |
| `IMGBB_DEFAULT_EXPIRATION` | No | — | Default imgBB auto-delete seconds (`60`–`15552000`). |

---

## API Usage Snippets

### 1. Convert to JPEG XL (`.jxl`) & Upload to imgBB

```bash
curl -X POST https://your-host.vercel.app/api/v1/process \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "url": "https://example.com/sample.png",
    "name": "hero-jxl",
    "format": "jxl",
    "output": "imgbb",
    "imgbb": { "expiration": 3600 },
    "options": { "quality": 82, "effort": 6 }
  }'
```

### 2. Create Multi-Size `.ico` & Push to Authenticated Endpoint (`webhook`)

```bash
curl -X POST https://your-host.vercel.app/api/v1/process \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "base64": "iVBORw0KGgoAAAANSUhEUg...",
    "name": "brand-icon",
    "format": "ico",
    "options": { "icoSizes": [16, 32, 48] },
    "output": "webhook",
    "webhook": {
      "url": "https://api.example.com/uploads/icons",
      "method": "POST",
      "payloadFormat": "multipart",
      "fileFieldName": "file",
      "headers": { "Authorization": "Bearer TARGET_TOKEN" },
      "cookie": "session=xyz; csrf=123",
      "extraFields": { "category": "branding" }
    }
  }'
```

### 3. Resize & Compress in Code (`targetSizeKb` + `scalePercent`)

```ts
const response = await fetch('https://your-host.vercel.app/api/v1/process', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': process.env.API_KEY!,
  },
  body: JSON.stringify({
    url: 'https://example.com/large-photo.png',
    name: 'thumbnail',
    format: 'webp',
    mode: 'manual',
    resize: { scalePercent: 50 },
    options: { targetSizeKb: 100 },
  }),
});
const data = await response.json();
```

---

## Platform Notes & Architecture

- **Vercel 4.5 MB JSON Limit:** Serverless request payloads exceeding 4.5 MB fail at the Vercel platform layer; pass a direct binary image `http(s)` URL in `url` when processing large source files.
- **Full Documentation:** See [DOC.md](DOC.md) for complete schemas, `webhook` `payloadFormat` payloads (`multipart`, `binary`, `json`), forbidden headers, imgBB response shape, security architecture, and error code mappings.
