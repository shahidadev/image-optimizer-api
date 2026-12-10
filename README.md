<div align="center">

# Image Optimizer API (`image-optimizer-api`)

**All-in-one TypeScript Image Compressor, Resizer, Format Converter & Delivery API (WebP · AVIF · JXL · ICO · PNG · JPEG · GIF · TIFF)**  
*Smart Auto Optimization with Resize & Target KB Budget, Permanent (`Never Expire`) or Expiring `imgBB` Uploads (with Per-Request Keys), Authenticated Webhooks, and a Built-in Playground.*

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.12-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Hono](https://img.shields.io/badge/Hono-REST%20API-E36002?logo=hono&logoColor=white)](https://hono.dev/)
[![Sharp](https://img.shields.io/badge/Sharp-libvips-99CC00)](https://sharp.pixelplumbing.com/)
[![JPEG XL](https://img.shields.io/badge/JPEG%20XL-WASM%20.jxl-6B4FBB)](https://jpegxl.info/)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/import?repository-name=image-optimizer-api&s=https%3A%2F%2Fgithub.com%2Fshahidadev%2Fimage-optimizer-api&env=API_KEYS,CHALLENGE_SECRET,IMGBB_API_KEY&envDescription=API_KEYS%20protects%20%2Fapi%2Fv1%2Fprocess%2C%20CHALLENGE_SECRET%20signs%20demo%20puzzles%20(%3E%3D16%20chars)%2C%20IMGBB_API_KEY%20enables%20default%20imgBB%20uploads.&project-name=image-optimizer-api)

[Playground (`/`)] · [Interactive API Docs (`/docs`)] · [Full Engineering Reference (`DOC.md`)](DOC.md)

</div>

---

## Why This Project Exists

Most image microservices force you to compromise: they compress OR upload, break on Vercel's 4.5 MB payload cap, lack `.jxl`/`.ico` support, or leak private keys into frontend bundles. **`image-optimizer-api`** solves all of that in one fast, strictly validated TypeScript service:

1. **Works Cleanly on Free-Tier Serverless (`4.5 MB` Limit Bypass):** Accepts JSON (`base64`, Data URIs, URL-safe base64, direct `http(s)` image `url`s) *and* `multipart/form-data` uploads, with SSRF DNS/IP pinning for external fetch & delivery.
2. **Auto Optimize + Separate Quality % + Resize + Target KB Budget:** Keep `mode: "auto"` to pick compact encodings while independently tuning **`quality` (`1–100%`)**, **`resize`** (`scalePercent`, `width`, `height`, `fit`), and **`targetSizeKb`**. When both `quality` and `targetSizeKb` are set, `quality` acts as the max quality ceiling and lowers automatically down to `10%` only if needed to hit your KB budget.
3. **Flexible Delivery (`base64`, `imgbb` Never-Expire / Expiring, Authenticated `webhook`):**
   - Upload to **imgBB** using either server `IMGBB_API_KEY` or a caller's own `imgbb.apiKey` inside the JSON request body (returns links + complete official imgBB JSON).
   - Set `"expiration": 0`, `null`, or `"never"` (or leave `.env` `IMGBB_DEFAULT_EXPIRATION` blank) for **permanent never-expire** imgBB uploads.
   - Or push directly to your own CMS/storage endpoint (`output: "webhook"`) with custom `headers`, `cookie`, and `multipart` / raw `binary` / `json` bodies.
4. **Zero Secret Leakage:** The `/` browser playground routes through a stateless HMAC SVG puzzle + honeypot + per-IP rate limiter (`/api/demo/process`) and never sees `API_KEYS` or server `IMGBB_API_KEY`.

---

## Key Features & Supported Formats

| Capability | Details |
| --- | --- |
| **Input Formats (11)** | JPEG, PNG, WebP, AVIF, GIF, TIFF, SVG, HEIF/HEIC, BMP, ICO, JPEG XL (`.jxl`) via `base64` (standard/base64url), direct `http(s)` `url`, or `multipart/form-data` `file` |
| **Output Formats (8 + `auto`)** | `auto`, `webp`, `avif`, `jxl` (`@jsquash/jxl/encode.js` WASM), `ico` (PNG-in-ICO `<=256px` auto-fit + `options.icoSizes`), `jpeg` (`jpg` alias), `png`, `gif`, `tiff` (`tif` alias) |
| **Auto Optimize + Quality + Resize + Budget** | Works in **both** `mode: "auto"` and `mode: "manual"` — combine `quality` (`1–100%`, top-level or `options.quality`), `resize`, and `targetSizeKb` (`quality` works across JPEG/WebP/AVIF/JXL/PNG/ICO/GIF/TIFF) |
| **Custom Output Naming (`name`)** | Path-traversal safe (`output.name` & case-preserving `output.filename`, max 80 chars), reused across downloads, imgBB `name`, and webhook filenames |
| **Delivery: `base64`** | Returns base64 + optional `dataUri` (`includeDataUri: true`) |
| **Delivery: `imgbb` (up to 32 MiB)** | `POST https://api.imgbb.com/1/upload` with caller `imgbb.apiKey` (or env `IMGBB_API_KEY`); pass `expiration: 0` / `null` / `"never"` for permanent storage; returns links + complete official JSON in `output.imgbb` |
| **Delivery: `webhook`** | Dispatches output via `multipart`, raw `binary` (`X-Image-Filename`), or `json` with custom `headers`, `cookie`, and SSRF/redirect protection |
| **Strict Security** | `API_KEYS` (`x-api-key` / Bearer) on `/api/v1/process`, open CORS (`Access-Control-Allow-Origin: *`) for browser/Postman access, SSRF IP-pinning (`allowRedirects: false` on webhooks, magic-byte validation on `url` inputs) |

---

## Quick Start (Local Development)

Requires **Node.js `>=20.12.0`**. `src/local-server.ts` automatically loads `.env` via `loadDotEnvIfPresent` and emits structured JSON errors (`HTTP_PARSE_ERROR` / `BAD_REQUEST`) instead of blank `400` responses.

```bash
git clone https://github.com/shahidadev/image-optimizer-api.git
cd image-optimizer-api
npm install
cp .env.example .env
# Edit .env with API_KEYS, CHALLENGE_SECRET, and IMGBB_API_KEY
npm run dev
```

Or compile and run production Node build:

```bash
npm run typecheck
npm run build
npm start
```

Open:
- **Interactive Playground:** `http://localhost:3000/`
- **HTML API Docs:** `http://localhost:3000/docs`
- **Health Check:** `http://localhost:3000/health`

---

## Postman Testing Guide (`raw JSON` & `form-data`) & Troubleshooting

### Option A — JSON Request (`Body -> raw -> JSON`)

1. **Method:** **`POST`** *(use `http://localhost:3000/api/v1/process`, NOT `https://`)*.
2. **Headers tab:**
   | Key | Value |
   | --- | --- |
   | `Content-Type` | `application/json` |
   | `x-api-key` | Your key from `.env` `API_KEYS` *(or `Authorization: Bearer <key>`)* |
3. **Body tab -> `raw` -> `JSON`:**
   ```json
   {
     "url": "https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png",
     "name": "hero-compressed",
     "mode": "auto",
     "format": "webp",
     "quality": 78,
     "resize": { "scalePercent": 50 },
     "targetSizeKb": 120,
     "output": "imgbb",
     "imgbb": {
       "apiKey": "OPTIONAL_USER_OWN_IMGBB_KEY",
       "expiration": 0
     }
   }
   ```
   > **imgBB Never Expire:** Set `"expiration": 0` (or `null` / `"never"`) or leave `.env` `IMGBB_DEFAULT_EXPIRATION` blank so the API omits `expiration`. Also check your **imgBB account settings** (`Auto delete image` -> `Don't autodelete`), since imgBB falls back to your account default whenever `expiration` is omitted (`15552000` = 180 days max via API).

### Option B — Direct File Upload (`Body -> form-data`)

1. **Method:** **`POST`** -> `http://localhost:3000/api/v1/process`
2. **Headers:** `x-api-key: <key>` *(do NOT manually add `Content-Type`; Postman sets the multipart boundary automatically)*.
3. **Body -> `form-data`:**
   - `file` (`Type: File`) -> select a local `.png`/`.jpg`/`.webp` file
   - Optional text fields: `name`, `format`, `mode`, `quality` (`1–100`), `targetSizeKb`, `output`, and JSON strings for `resize`, `options`, `imgbb` (e.g. `{"expiration": 0}`), `webhook`.

### Common Errors & Exact Fixes

| Error in Postman | Cause | Fix |
| --- | --- | --- |
| **`400 Bad Request` (`HTTP_PARSE_ERROR` / `BAD_REQUEST`)** | Used `https://localhost:3000`, trailing backslash `\`, unencoded spaces in URL, or malformed header/newlines. | Check `http://` (no TLS on local dev), clean URL path, clean header values. |
| **`400` (`INVALID_JSON` / `VALIDATION_ERROR`)** | Non-JSON raw text, wrong enum like invalid format, or both `base64` and `url` set. | Send valid JSON (`raw -> JSON`) or `form-data` with `file`; server accepts `"jpg"`/`"tif"`, BOM JSON, base64url, and empty optional strings automatically. |
| **`404 Not Found` / `405 METHOD_NOT_ALLOWED`** | Postman method left on `GET` instead of `POST`. | Change method dropdown to **`POST`**. |
| **`503 SERVICE_UNAVAILABLE` / `IMGBB_NOT_CONFIGURED`** | Missing `.env` values or old Node process running before `.env` edit. | Set `API_KEYS` / `IMGBB_API_KEY` in `.env` and restart server (or pass `"imgbb": { "apiKey": "..." }`). |
| **`401 UNAUTHORIZED`** | Header key doesn't match `.env` `API_KEYS`. | Verify `x-api-key` or `Authorization: Bearer`. |

---

## API Usage Examples

### 1. Auto Optimize + Resize + Target KB + Permanent Upload to User's imgBB Account

```bash
curl -X POST https://your-host.vercel.app/api/v1/process \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "url": "https://example.com/sample.png",
    "name": "product-banner",
    "mode": "auto",
    "format": "webp",
    "resize": { "width": 1200, "fit": "inside" },
    "options": { "targetSizeKb": 150 },
    "output": "imgbb",
    "imgbb": {
      "apiKey": "USER_OWN_IMGBB_API_KEY",
      "expiration": 0
    }
  }'
```

### 2. Multi-Size `.ico` Favicon -> Authenticated Custom Endpoint (`webhook`)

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

### 3. Convert to JPEG XL (`.jxl`) in Node.js (`fetch`)

```ts
const response = await fetch('https://your-host.vercel.app/api/v1/process', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': process.env.API_KEY!,
  },
  body: JSON.stringify({
    url: 'https://example.com/large-photo.png',
    name: 'archive-master',
    format: 'jxl',
    mode: 'auto',
    resize: { scalePercent: 50 },
    options: { targetSizeKb: 100 },
  }),
});
const data = await response.json();
console.log(data.output.filename, data.output.bytes, data.output.savingsPercent);
```

---

## Environment Variables

See [.env.example](.env.example):

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | Recommended | `development` | Set `production` in deployed environments. |
| `PORT` | No | `3000` | Local HTTP server port for `src/local-server.ts`. |
| `API_KEYS` | Yes (prod) | — | Comma-separated API keys protecting `/api/v1/process`. |
| `CHALLENGE_SECRET` | Yes (prod) | Random in dev | HMAC secret (`>= 16` chars in prod) for demo puzzles. |
| `MAX_IMAGE_BYTES` | No | `26214400` (25 MB) | Max input bytes for `/api/v1/process`. |
| `DEMO_MAX_IMAGE_BYTES` | No | `10485760` (10 MB) | Max input bytes for `/api/demo/process`. |
| `MAX_INPUT_PIXELS` | No | `64000000` (64 MP) | Decompression-bomb input pixel guard. |
| `IMGBB_API_KEY` | Optional | — | Server fallback key when `imgbb.apiKey` is omitted in request. |
| `IMGBB_DEFAULT_EXPIRATION` | No | `undefined` (never expire) | Optional default auto-delete seconds (`60`–`15552000`; `0`/`never`/blank = permanent). |

---

## Suggested GitHub Repository Topics

When creating `https://github.com/shahidadev/image-optimizer-api`, add these GitHub repository topics for search discoverability:
`image-optimizer` · `image-compressor` · `image-converter` · `image-resizer` · `image-api` · `webp` · `avif` · `jpeg-xl` · `ico` · `imgbb` · `webhook` · `hono` · `sharp` · `typescript` · `vercel`

- Full Schemas, Security Details & Error Codes: [DOC.md](DOC.md)
