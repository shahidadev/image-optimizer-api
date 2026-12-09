<div align="center">

# Image Studio API (`image-studio-api`)

**All-in-one TypeScript Image Compressor, Resizer, Converter & Delivery API (WebP · AVIF · JXL · ICO · PNG · JPEG · GIF · TIFF)**  
*Smart Auto Optimization with Resize & Target KB Budget, Direct `imgBB` CDN Uploads (with Full Official JSON & Per-Request Keys), Authenticated Webhooks, and a Built-in Playground UI.*

[![TypeScript](https://img.shields.io/badge/TypeScript-5%2F7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.12-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Hono](https://img.shields.io/badge/Hono-Fast%20Web%20API-E36002?logo=hono&logoColor=white)](https://hono.dev/)
[![Sharp](https://img.shields.io/badge/Sharp-libvips-99CC00)](https://sharp.pixelplumbing.com/)
[![JPEG XL](https://img.shields.io/badge/JPEG%20XL-WASM%20.jxl-6B4FBB)](https://jpegxl.info/)

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fshahidadev%2Fimage-studio-api&env=API_KEYS,CHALLENGE_SECRET,IMGBB_API_KEY&envDescription=API_KEYS%20secures%20%2Fapi%2Fv1%2Fprocess%2C%20CHALLENGE_SECRET%20signs%20demo%20puzzles%20(%3E%3D16%20chars)%2C%20IMGBB_API_KEY%20enables%20default%20imgBB%20uploads.&project-name=image-studio-api&repository-name=image-studio-api)

[Playground (`/`)] · [Interactive API Docs (`/docs`)] · [Full Engineering Reference (`DOC.md`)](DOC.md)

</div>

---

## Why This Project Exists

Most lightweight image microservices only resize/compress OR only proxy uploads, break on Vercel serverless limits, or expose API keys inside frontend bundles. **`image-studio-api`** solves all of that in one clean TypeScript service:

1. **Free-Tier Serverless Friendly:** Accepts inline `base64` / Data URIs *and* direct `http(s)` image `url` inputs (with SSRF DNS/IP pinning) so large upstream images bypass Vercel's **4.5 MB** JSON request ceiling cleanly.
2. **Smart Auto Optimization That Still Obeys Dimensions & Size Budgets:** Use `mode: "auto"` to let the pipeline choose the smallest clean encoding while still honoring `resize` (`scalePercent`, `width`, `height`, `fit`) and `options.targetSizeKb`.
3. **Bring Your Own Storage or Keys:** Return `base64`, upload to **imgBB** (using server `IMGBB_API_KEY` or a caller's own `imgbb.apiKey` in the request body so every user can upload straight into their own account) and receive the **full official imgBB JSON payload**, or push the processed asset straight to any **custom authenticated webhook** with your own HTTP headers and cookies.
4. **Zero Key Leakage:** The public `/` demo playground runs against a separate stateless HMAC SVG math challenge + honeypot + per-IP rate-limited endpoint (`/api/demo/process`) and never sees `API_KEYS` or server `IMGBB_API_KEY`.

---

## Key Features & Supported Formats

| Capability | Details |
| --- | --- |
| **Input Formats (11)** | JPEG, PNG, WebP, AVIF, GIF, TIFF, SVG, HEIF/HEIC, BMP, ICO, JPEG XL (`.jxl`) via `base64` or direct `http(s)` `url` |
| **Output Formats (8 + `auto`)** | `auto`, `webp`, `avif`, `jxl` (`@jsquash/jxl/encode.js` WASM), `ico` (PNG-in-ICO `<=256px` auto-fit + `options.icoSizes`), `jpeg`, `png`, `gif`, `tiff` |
| **Auto Optimize + Resize + Budget** | Works in **both** `mode: "auto"` and `mode: "manual"` — combine `resize.scalePercent` / `width` / `height` with `options.targetSizeKb` |
| **Custom Output Naming (`name`)** | Path-traversal safe (`output.name` & case-preserving `output.filename`, max 80 chars), reused for downloads, imgBB `name`, and webhook filenames |
| **Delivery: `base64`** | Returns encoded base64 + optional `dataUri` (`includeDataUri: true`) |
| **Delivery: `imgbb` (up to 32 MiB)** | `POST https://api.imgbb.com/1/upload` with `imgbb.apiKey` (optional per-request user key overriding `IMGBB_API_KEY`) & `imgbb.expiration`; returns links + complete official JSON in `output.imgbb` |
| **Delivery: `webhook`** | Sends processed output via `multipart`, raw `binary` (`X-Image-Filename`), or `json` to caller's endpoint with custom `headers`, `cookie`, and SSRF/redirect protection |
| **Strict Security** | `API_KEYS` (`x-api-key` / Bearer) on `/api/v1/process`, explicit `CORS_ORIGINS` allowlist (`*` rejected), SSRF IP-pinning (`allowRedirects: false` on webhooks, magic-byte image validation on `url` inputs) |

---

## Quick Start (Local Development)

Requires **Node.js `>=20.12.0`**. `src/server.ts` automatically loads `.env` if present via `loadDotEnvIfPresent`.

```bash
git clone https://github.com/shahidadev/image-studio-api.git
cd image-studio-api
npm install
cp .env.example .env
# Edit .env with API_KEYS, CHALLENGE_SECRET, and IMGBB_API_KEY
npm run dev
```

Or build and run the production bundle:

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

## Postman Testing Guide & Troubleshooting

Follow these exact steps when testing `POST /api/v1/process` in **Postman**:

1. **Method:** Change the dropdown from `GET` to **`POST`** *(crucial — `GET` returns `405 METHOD_NOT_ALLOWED`)*.
2. **URL:**
   ```text
   http://localhost:3000/api/v1/process
   ```
   *(Trailing slash `/api/v1/process/` is also supported.)*
3. **Headers tab:**
   | Key | Value |
   | --- | --- |
   | `Content-Type` | `application/json` |
   | `x-api-key` | Your secret key from `.env` `API_KEYS` *(or `Authorization: Bearer <key>`)* |
4. **Body tab:** Select **`raw`** -> **`JSON`** and paste:
   ```json
   {
     "url": "https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png",
     "name": "hero-compressed",
     "mode": "auto",
     "format": "webp",
     "resize": { "scalePercent": 50 },
     "options": { "targetSizeKb": 120 },
     "output": "imgbb",
     "imgbb": {
       "apiKey": "OPTIONAL_YOUR_OWN_IMGBB_KEY",
       "expiration": 3600
     }
   }
   ```

### Common Postman Errors & Exact Fixes

| Error in Postman | Cause | Fix |
| --- | --- | --- |
| **`404 Not Found`** | Request used **`GET`** on an older server build, or URL typo (`localhost:3000/api/v1/proces` / wrong port). | Rebuild (`npm run build`), restart `npm start`, verify **`POST`** method and exact path `/api/v1/process`. |
| **`405 METHOD_NOT_ALLOWED`** | Postman method was left on `GET` / `PUT`. | Switch request method to **`POST`**. |
| **`503 SERVICE_UNAVAILABLE`** | `.env` `API_KEYS` missing or an older server process was already running on port `3000` before `.env` was saved. | Stop the old process on port `3000`, set `API_KEYS` in `.env`, run `npm run build && npm start`. |
| **`503 IMGBB_NOT_CONFIGURED`** | Neither `.env` `IMGBB_API_KEY` nor request `imgbb.apiKey` was provided (or server needs restart after editing `.env`). | Set `IMGBB_API_KEY` in `.env` and restart server, **or** pass `"imgbb": { "apiKey": "YOUR_KEY" }` inside the JSON request body. |
| **`401 UNAUTHORIZED`** | Missing or wrong `x-api-key` / `Authorization: Bearer` header. | Match the exact value configured in `.env` `API_KEYS`. |

---

## API Usage Examples

### 1. Auto Optimize + Resize + Target KB + Upload to User's Own imgBB Account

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
      "expiration": 3600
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
| `PORT` | No | `3000` | Local HTTP server port for `src/server.ts`. |
| `API_KEYS` | Yes (prod) | — | Comma-separated API keys protecting `/api/v1/process`. |
| `CORS_ORIGINS` | No | `[]` | Explicit browser origins (wildcard `*` rejected). |
| `CHALLENGE_SECRET` | Yes (prod) | Random in dev | HMAC secret (`>= 16` chars in prod) for demo puzzles. |
| `MAX_IMAGE_BYTES` | No | `26214400` (25 MB) | Max input bytes for `/api/v1/process`. |
| `DEMO_MAX_IMAGE_BYTES` | No | `10485760` (10 MB) | Max input bytes for `/api/demo/process`. |
| `MAX_INPUT_PIXELS` | No | `64000000` (64 MP) | Decompression-bomb input pixel guard. |
| `IMGBB_API_KEY` | Optional | — | Server fallback key when `imgbb.apiKey` is omitted in request. |
| `IMGBB_DEFAULT_EXPIRATION` | No | — | Default imgBB auto-delete seconds (`60`–`15552000`). |

---

## Suggested GitHub Repository Topics

When pushing to `https://github.com/shahidadev/image-studio-api`, add these GitHub repository topics for search discoverability:
`image-compressor` · `image-converter` · `image-resizer` · `image-optimization` · `webp` · `avif` · `jpeg-xl` · `ico` · `imgbb` · `webhook` · `hono` · `sharp` · `vercel` · `typescript`

- Full Schemas, Security Details & Error Codes: [DOC.md](DOC.md)
