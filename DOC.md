# API & Technical Documentation (`DOC.md`)

Complete reference for endpoints, authentication, security guarantees, compression/conversion options, pipeline behavior, error codes, and client integrations.

---

## 1. Endpoints Overview

| Method & Path | Auth / Gate | Max Image Limit | Purpose |
| :--- | :--- | :--- | :--- |
| `GET /` | Public | — | Manual browser playground UI (uses `/api/demo/*`, never embeds API keys). |
| `GET /docs` | Public | — | Built-in HTML API documentation page. |
| `GET /health` | Public | — | Health check and active byte/pixel limits. |
| `POST /api/v1/process` | `API_KEYS` header | `MAX_IMAGE_BYTES` (default 25 MB) | Main programmatic image processing endpoint. |
| `GET /api/demo/challenge` | Public (`no-store`) | — | Generates a stateless HMAC-signed SVG arithmetic puzzle (`90s` TTL). |
| `POST /api/demo/process` | Valid human challenge | `DEMO_MAX_IMAGE_BYTES` (default 10 MB) | Public demo endpoint backing `/`. |

---

## 2. Authentication & Cross-Origin Security

### API Authentication (`/api/v1/process`)
Provide any configured key from `API_KEYS` (checked with SHA-256 + `crypto.timingSafeEqual`) using either header:

```http
x-api-key: YOUR_API_KEY
```
or:
```http
Authorization: Bearer YOUR_API_KEY
```

- Missing or mismatched keys return `401 UNAUTHORIZED`.
- If `API_KEYS` is empty, `/api/v1/process` returns `503 SERVICE_UNAVAILABLE`.

### Cross-Origin Calls (`CORS_ORIGINS`)
- Cross-origin browser access is **disabled by default** (`CORS_ORIGINS=""`).
- To allow specific trusted internal web apps, set `CORS_ORIGINS` to a comma-separated list of exact origins (e.g. `https://app.example.com,https://admin.example.com`).
- Wildcard `*` is explicitly rejected at startup.
- Only exact matching `Origin` headers receive `Access-Control-Allow-Origin` and `Vary: Origin` (covering `OPTIONS` preflight and `POST` responses).
- **Security Note:** Never embed a secret `API_KEYS` token in untrusted or public frontend JavaScript—call `/api/v1/process` from your backend or proxy requests through an authenticated server route.

### Homepage Human Gate (`/`)
The manual playground on `/` **never** receives `API_KEYS` and calls `/api/demo/challenge` + `/api/demo/process`. Every demo submission requires:
1. Valid HMAC-SHA256 challenge `token` within its 90-second TTL.
2. Exact puzzle `answer`.
3. Empty hidden `honeypot` field.
4. Non-replayed `challengeId` and <= 10 requests/minute per IP on the warm container instance.

---

## 3. Input & Output Transport (and Vercel 4.5 MB Bypass)

Vercel Serverless Functions enforce a **4.5 MB** cap on HTTP request and response bodies. Because `base64` expands binary size by ~33%, raw images above ~3.2 MB exceed 4.5 MB when sent as inline JSON.

### Input Modes (Mutually Exclusive)
Provide **exactly one** of:
- `base64` (`string`): Raw base64 or Data URI (`data:image/...;base64,...`, `data:application/octet-stream;base64,...`, `data:;base64,...`). Format is always verified from magic bytes inside the decoded buffer, never trusted from the MIME prefix.
- `url` (`string`, max 2048 chars): Public `http://` or `https://` image URL.
  - Share URLs matching `https://tmpfiles.org/<id>/<filename>` (or `http://www.tmpfiles.org/...`) are automatically normalized to `https://tmpfiles.org/dl/<id>/<filename>`.

### SSRF & Stream Protections on `url`
- Rejects non-HTTP(S) schemes and embedded `user:pass@` credentials.
- Resolves DNS and rejects loopback (`127.0.0.0/8`, `::1`), RFC1918 private (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64.0.0/10`), ULA (`fc00::/7`), multicast/reserved, and IPv4-mapped/NAT64 IPv6 (`::ffff:127.0.0.1`, `64:ff9b::/96`).
- Pins TCP connections to the validated IP(s) to block DNS-rebinding TOCTOU.
- Re-validates every HTTP `3xx` redirect target (`maxRedirects = 3`), enforces a `10s` timeout, and aborts streaming reads immediately if bytes exceed `maxBytes`.

### Output Modes
- `output: "base64"` *(default)*: Returns `"base64"` in JSON (with `"mimeType"`). Set `"includeDataUri": true` only if you also need `"dataUri": "data:<mime>;base64,..."` (disabled by default to avoid doubling JSON size).
- `output: "tmpfiles"`: Uploads the processed image via `multipart/form-data` to `https://tmpfiles.org/api/v1/upload` (max 100 MB on tmpfiles.org) and returns `{ url, directUrl, expiresInSeconds }`. Retention `expireSeconds` defaults to `TMPFILES_DEFAULT_EXPIRE` (`3600`) and clamps to `60..172800` (48 hours). Note that `tmpfiles.org` files are publicly reachable by URL until expiry.

---

## 4. Processing Pipeline & Optimization Behavior

### Single-Pass Execution Order
1. **Input Acquire & Stream Cap:** Both `Content-Length` and chunked request bodies are capped at `Math.ceil(maxBytes * 1.45) + 65536` bytes.
2. **Magic-Byte Decode & Bomb Guard:**
   - Native `sharp` (`jpeg`, `png`, `webp`, `avif`, `gif`, `tiff`, `svg`, `heif`) checked against `MAX_INPUT_PIXELS`.
   - `.bmp`: validates dimensions and palette header before `bmp-js` decode; maps 24-bit/non-alpha BMPs as opaque RGB and 15/32-bit BMPs as RGBA (`ABGR -> RGBA`).
   - `.ico`: parses layers via `decode-ico` and picks the highest-resolution layer (`width * height`, tie-break `bpp`), preserving transparency.
   - `.jxl`: parses ISO 18181-1 `SizeHeader` from codestream or `jxlc`/`jxlp` boxes upfront against `MAX_INPUT_PIXELS` before decoding via `@jsquash/jxl/decode.js` WASM.
3. **EXIF Auto-Orient:** `.rotate()` applies EXIF orientation upfront so portrait photos get upright width/height before resizing.
4. **Resize (Optional):** Applies either `scalePercent` (`1..400`) or pixel dimensions (`width`, `height`, `fit`, `withoutEnlargement`). Upscaled target dimensions are also checked against `MAX_INPUT_PIXELS`.
5. **Alpha / Transparency Handling:** Preserved natively for `png`, `webp`, `avif`, `gif`, and `tiff`; flattened onto `options.background` (default `#ffffff`) when outputting `jpeg`.
6. **Single Final Encode + Compression:** Encodes once into the target format.

### `mode: "auto"` (Default) vs `mode: "manual"`
- **`mode: "auto"`:** Applies tuned per-format defaults as a base and merges any explicit `options` you pass on top:
  - `jpeg`: `mozjpeg: true`, `progressive: true`, `chromaSubsampling: "4:2:0"`, `quality: 82` (`78` if input `> 4 MP`).
  - `png`: Runs both `palette: true` (`libimagequant`, `quality: 88`, `compressionLevel: 9`, `effort: 7`) and lossless `palette: false` (`compressionLevel: 9`), picking whichever produces fewer bytes (skipped if `palette` or `lossless: true` was explicitly set).
  - `webp`: `quality: 82`, `alphaQuality: 90`, `smartSubsample: true`, `effort: 4`.
  - `avif`: `quality: 58`, `effort: 4`, `chromaSubsampling: "4:2:0"`.
  - `gif`: `effort: 7`, `colours: 256`, `dither: 1.0`.
  - `tiff`: `compression: hasAlpha ? "lzw" : "webp"`, `quality: 82`.
- **`format: "auto"` Size-First Rule:** In `mode: "auto"`, `format: "auto"` targets `webp` first. If no resize/`targetSizeKb`/`lossless`/`quality >= 95` was requested and `webp` outputs more bytes than an already-compact encodable input (e.g. an optimized `avif` or tiny `png`), it falls back to keeping/re-encoding the smaller input format.
- **No-Bloat Guard & Privacy/Orientation Precedence:** Raw `inputBuffer` passthrough triggers in `auto` mode only when output bytes `>=` input bytes **and** no EXIF rotation (`orientation > 1` with `autoOrient: true`) or sensitive EXIF/XMP/IPTC metadata (`stripMetadata: true`) needed removal.
- **`mode: "manual"`:** Disables auto-defaults and No-Bloat passthrough; `format: "auto"` preserves an encodable input format (or `webp` for `.bmp`/`.ico`/`.jxl`/`.svg`).
- **`targetSizeKb` Binary Search:** When `options.targetSizeKb` is set (for `jpeg`, `webp`, `avif`, or `png` with `palette: true`), tests quality bounds (`25` and `95`) and binary-searches up to 5 steps to find the highest quality fitting `<= targetSizeKb * 1024`. Reports `applied.targetSizeReached: true | false`.

---

## 5. Complete Request & Response Reference

### Request Body (`POST /api/v1/process`)

All object schemas are `.strict()` — unknown keys return `400 VALIDATION_ERROR`.

```json
{
  "base64": "string (optional, XOR with url)",
  "url": "string (optional, XOR with base64)",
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

#### Field Constraints
- `resize.scalePercent` (`1..400`) is mutually exclusive with `resize.width` / `resize.height` (`1..16384`).
- `expireSeconds` (`60..172800`) applies when `output === "tmpfiles"`.
- `options.quality` (`1..100`), `options.targetSizeKb` (`> 0`, max `100000`), `options.colours` (`2..256`), `options.compressionLevel` (`0..9`), `options.dither` (`0..1`), `options.alphaQuality` (`0..100`).
- `options.effort` (`0..9` accepted in schema) is automatically clamped per format (`webp`: `0..6`, `png`/`gif`: `1..10`, `avif`: `0..9`).
- `options.background` accepts hex (`#rgb`..`#rrggbbaa`), `rgb(...)`, `rgba(...)`, or CSS color names.

> For `POST /api/demo/process`, include an additional top-level object:
> `"challenge": { "token": "<from GET /api/demo/challenge>", "answer": "<puzzle answer>", "honeypot": "" }`.

### Success Response (`200 OK`)

**When `output: "base64"`:**
```json
{
  "ok": true,
  "input": {
    "format": "png",
    "width": 1600,
    "height": 1200,
    "bytes": 845120,
    "hasAlpha": true
  },
  "output": {
    "type": "base64",
    "format": "webp",
    "mimeType": "image/webp",
    "width": 800,
    "height": 600,
    "bytes": 96420,
    "savingsPercent": 88.59,
    "hasAlpha": true,
    "base64": "UklGR..."
  },
  "applied": {
    "mode": "auto",
    "pipeline": ["decode", "autoOrient", "resize", "encode:webp"],
    "sizeGuardTriggered": false,
    "params": {
      "quality": 82,
      "alphaQuality": 90,
      "smartSubsample": true,
      "effort": 4
    }
  }
}
```

**When `output: "tmpfiles"`:**
```json
{
  "ok": true,
  "input": { "format": "png", "width": 2400, "height": 1800, "bytes": 5240000, "hasAlpha": false },
  "output": {
    "type": "tmpfiles",
    "format": "avif",
    "mimeType": "image/avif",
    "width": 2400,
    "height": 1800,
    "bytes": 312400,
    "savingsPercent": 94.04,
    "hasAlpha": false,
    "url": "https://tmpfiles.org/987654/processed.avif",
    "directUrl": "https://tmpfiles.org/dl/987654/processed.avif",
    "expiresInSeconds": 3600
  },
  "applied": {
    "mode": "auto",
    "pipeline": ["decode", "autoOrient", "encode:avif"],
    "sizeGuardTriggered": false,
    "params": { "quality": 58, "effort": 4, "chromaSubsampling": "4:2:0" }
  }
}
```

### Error Responses

All errors return `{ "ok": false, "error": { "code": "...", "message": "..." } }`:

| HTTP | Error Codes | Cause |
| :--- | :--- | :--- |
| `400` | `INVALID_JSON`, `VALIDATION_ERROR`, `INVALID_BASE64`, `INVALID_URL`, `SSRF_BLOCKED`, `DNS_LOOKUP_FAILED`, `TOO_MANY_REDIRECTS`, `EMPTY_IMAGE`, `UNSUPPORTED_FORMAT`, `PIXEL_LIMIT_EXCEEDED`, `INVALID_OPTION` | Bad JSON, unknown/conflicting fields, invalid base64/URL, blocked private IP, unrecognized image magic bytes, or pixel/color limits exceeded. |
| `401` | `UNAUTHORIZED` | Missing or invalid `x-api-key` / `Authorization: Bearer` header. |
| `403` | `CHALLENGE_EXPIRED`, `CHALLENGE_INVALID_SIGNATURE`, `CHALLENGE_WRONG_ANSWER`, `CHALLENGE_HONEYPOT`, `CHALLENGE_REPLAYED` | Demo human challenge failed on `/api/demo/process`. |
| `413` | `PAYLOAD_TOO_LARGE` | Request body, decoded base64, or remote image stream exceeds configured byte cap. |
| `422` | `INVALID_IMAGE` | Corrupt or truncated image bitstream / BMP / ICO / JXL payload. |
| `429` | `CHALLENGE_RATE_LIMITED` | Demo IP exceeded 10 requests/minute on warm container. |
| `502` | `FETCH_FAILED`, `UPSTREAM_ERROR`, `TMPFILES_UPLOAD_FAILED` | Upstream URL fetch failed or `tmpfiles.org` upload failed. |
| `503` | `SERVICE_UNAVAILABLE` | `API_KEYS` is empty / not configured. |
| `504` | `FETCH_TIMEOUT` | Upstream image download exceeded 10s timeout. |

---

## 6. Code Examples

### 1. cURL — Base64 Auto-Optimize + Resize + Target KB
```bash
curl -X POST https://your-app.vercel.app/api/v1/process \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d '{
    "base64": "iVBORw0KGgoAAAANSUhEUg...",
    "format": "webp",
    "resize": { "scalePercent": 50 },
    "options": { "targetSizeKb": 120, "alphaQuality": 92 }
  }'
```

### 2. cURL — Bypass Vercel 4.5 MB Limit via `tmpfiles.org`
```bash
curl -X POST https://your-app.vercel.app/api/v1/process \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "url": "https://tmpfiles.org/123456/huge-image.png",
    "format": "avif",
    "output": "tmpfiles",
    "expireSeconds": 7200,
    "resize": { "width": 1920, "fit": "inside" },
    "options": { "quality": 58, "effort": 4 }
  }'
```

### 3. Node.js (`fetch`) — Convert Transparent PNG/JXL or Flatten to JPEG
```js
import { readFile } from 'node:fs/promises';

const inputBase64 = (await readFile('./input.png')).toString('base64');

const res = await fetch('https://your-app.vercel.app/api/v1/process', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-api-key': process.env.IMAGE_API_KEY,
  },
  body: JSON.stringify({
    base64: inputBase64,
    format: 'jpeg',
    mode: 'manual',
    resize: { width: 1200, height: 800, fit: 'cover' },
    options: {
      mozjpeg: true,
      progressive: true,
      quality: 82,
      background: '#ffffff',
      stripMetadata: true,
    },
  }),
});

const data = await res.json();
if (!res.ok) throw new Error(`${data.error.code}: ${data.error.message}`);
console.log(data.output.format, data.output.bytes, `${data.output.savingsPercent}% saved`);
```

### 4. Python (`requests`) — Decode `.jxl` / `.bmp` / `.ico` & Save Processed Output
```python
import base64
import requests

with open("photo.jxl", "rb") as f:
    b64 = base64.b64encode(f.read()).decode("utf-8")

resp = requests.post(
    "https://your-app.vercel.app/api/v1/process",
    headers={"x-api-key": "YOUR_API_KEY"},
    json={
        "base64": b64,
        "format": "webp",
        "mode": "auto",
        "options": {"alphaQuality": 90},
    },
    timeout=30,
)
resp.raise_for_status()
payload = resp.json()

with open(f"out.{payload['output']['format']}", "wb") as out:
    out.write(base64.b64decode(payload["output"]["base64"]))
```
