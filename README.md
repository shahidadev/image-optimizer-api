# Image Converter, Resizer & Compressor API

A fast, self-contained **image compression, resizing, and format conversion API** built with TypeScript, Hono, and `sharp` (`libvips`), plus lightweight WASM/JS decoders for `.jxl`, `.bmp`, and `.ico`. Includes a human-gated manual playground at `/` and built-in API docs at `/docs`, with **zero database** and **zero external CAPTCHA/auth dependencies**.

Designed to deploy directly on **Vercel Free Tier** today and scale up to any paid Node.js / Docker server via environment variables alone.

---

## Key Features

- **Dual Input & Dual Output:**
  - **Input:** Raw/Data-URI `base64` **or** any public `http(s)` image `url` (automatically normalizes `https://tmpfiles.org/{id}/{name}` share links to `/dl/` direct downloads).
  - **Output:** Inline `base64` JSON **or** automatic upload to `tmpfiles.org` (`output: "tmpfiles"`) to bypass Vercel's 4.5 MB request/response payload cap.
- **Wide Format Support:**
  - **Decode (Input):** `jpeg`/`jpg`, `png`, `webp`, `avif`, `gif`, `tiff`, `svg`, `heif`/`heic` (where supported by `libvips`), `.bmp`, `.ico` (selects highest-resolution layer), and `.jxl` (JPEG XL).
  - **Encode (Output):** `auto`, `jpeg`, `png`, `webp`, `avif`, `gif` (single-frame), `tiff`.
- **Single-Pass Optimized Pipeline:**
  - Runs in optimal order: **Validate -> Magic-Byte Decode -> EXIF Auto-Orient -> Resize -> Alpha Flatten (JPEG only) -> Single Final Encode -> Metadata Control -> No-Bloat Guard**.
  - Never double-compresses into an intermediate format.
- **Auto-Optimize Mode (Default) & Full Manual Control:**
  - `mode: "auto"` inspects `hasAlpha`, dimensions, orientation, metadata, and byte size, applies format-tuned compression (`mozjpeg`, `libimagequant` PNG palette quantization, WebP `alphaQuality`, AVIF balanced effort), and enforces a privacy/orientation-safe **No-Bloat Guard**.
  - Supports target file-size binary search (`targetSizeKb`), percentage resizing (`scalePercent` 1–400%), and pixel resizing (`width`, `height`, `fit`, `withoutEnlargement`).
- **Built-in Security (Zero DB):**
  - Constant-time SHA-256 API key auth on `/api/v1/process` with optional exact-origin `CORS_ORIGINS` allowlist.
  - SSRF-hardened URL fetcher (DNS validation, private/loopback/metadata IP blocking, TCP IP pinning, manual redirect checks, streaming byte cap).
  - Stateless HMAC-signed SVG challenge + honeypot + warm-instance replay & burst limiting on `/` (`/api/demo/*`), with zero API keys ever exposed to client assets.

---

## Architecture & Project Structure

```text
image-conv-comp/
├── public/
│   ├── index.html          # Human-gated manual playground (/)
│   ├── docs.html           # Web API reference (/docs)
│   ├── app.js              # Playground client logic (/api/demo/* only)
│   └── styles.css          # Shared dark-mode styles
├── src/
│   ├── index.ts            # Vercel serverless entry (exports Hono app)
│   ├── server.ts           # Standalone Node.js server (@hono/node-server + static files)
│   ├── app.ts              # Hono routes, CORS, streaming JSON size cap, error handler
│   ├── schemas.ts          # Zod request schemas & cross-field rules
│   ├── types/
│   │   └── declarations.d.ts
│   └── lib/
│       ├── env.ts          # Typed environment loader & production guards
│       ├── auth.ts         # API key auth, CORS allowlist, HMAC SVG human challenge
│       ├── fetch-image.ts  # tmpfiles /dl/ rewriter & SSRF-hardened HTTP fetcher
│       ├── tmpfiles.ts     # tmpfiles.org multipart upload client
│       ├── decode.ts       # Magic-byte sniffer, JXL SizeHeader bomb guard, BMP/ICO/JXL/sharp decode
│       └── pipeline.ts     # Single-pass resize, alpha handling, auto/manual encode, targetSizeKb
├── tests/                  # Vitest test suite (env, auth, transport, decode, pipeline, api, web)
├── docs/                   # Design spec & implementation plan
├── .env.example
├── package.json
├── tsconfig.json
└── vercel.json
```

---

## Quick Start (Local Development)

### Prerequisites
- **Node.js >= 20.9.0** (required by `sharp@0.35.x`)

### Setup & Run

```bash
# 1. Install dependencies
npm install

# 2. Create local env file
cp .env.example .env

# 3. Start development server with hot reload (http://localhost:3000)
npm run dev
```

### Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Run standalone Node server with `tsx watch src/server.ts` |
| `npm run build` | Compile TypeScript (`src/` -> `dist/`) |
| `npm start` | Run compiled production server (`node dist/server.js`) |
| `npm run typecheck` | Run strict TypeScript type check (`tsc --noEmit`) |
| `npm test` | Run Vitest test suite (`tests/*.test.ts`) |

---

## Environment Variables

Copy `.env.example` to `.env` locally or configure these in Vercel / your hosting dashboard:

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `API_KEYS` | **Yes in prod** | — | Comma-separated secret keys accepted by `POST /api/v1/process` via `x-api-key` or `Authorization: Bearer`. |
| `CHALLENGE_SECRET` | **Yes in prod** | Random (dev only) | 16+ char (recommended 32+) secret used to HMAC-sign `/` human verification puzzles. |
| `CORS_ORIGINS` | No | `""` (disabled) | Comma-separated exact browser origins allowed for `/api/v1/*` (e.g. `https://app.example.com`). Wildcard `*` is rejected. |
| `MAX_IMAGE_BYTES` | No | `26214400` (25 MB) | Max input image bytes for `/api/v1/process` (URL fetch or non-Vercel base64). |
| `DEMO_MAX_IMAGE_BYTES` | No | `10485760` (10 MB) | Max input image bytes for public `/` demo (`/api/demo/process`). |
| `MAX_INPUT_PIXELS` | No | `64000000` (64 MP) | Decompression-bomb pixel cap applied to input decoding and upscaled resize targets. |
| `TMPFILES_DEFAULT_EXPIRE` | No | `3600` (1 hour) | Default retention seconds for `output: "tmpfiles"`, clamped to `60..172800` (48 hours). |
| `PORT` | No | `3000` | HTTP port for standalone `src/server.ts` (ignored on Vercel). |

---

## Deployment

### Vercel Free Tier (Hobby)
1. Push the repository to GitHub/GitLab/Bitbucket and import it into Vercel (or deploy with `vercel`).
2. Set `NODE_ENV=production`, `API_KEYS`, and `CHALLENGE_SECRET` in Vercel Environment Variables.
3. [`vercel.json`](file:///c:/MyFolder/VScode/antigravity-chats/image-conv-comp/vercel.json) routes `/api/*` and `/health` to `src/index.ts`, serves `public/` with `cleanUrls: true` (`/` and `/docs`), sets `maxDuration: 60`, and includes `node_modules/{sharp,@img,@jsquash}/**` for native `libvips` Linux `x64` binaries and `@jsquash/jxl` `.wasm` assets.
4. **Vercel 4.5 MB Payload Limit:** Vercel's HTTP gateway caps serverless request and response bodies at **4.5 MB** (~3.2 MB raw image when `base64`-encoded). For larger images on Vercel:
   - Pass `"url": "https://tmpfiles.org/..."` (or another public image URL) on input.
   - Set `"output": "tmpfiles"` on output.

### Paid Node.js / VPS / Docker Server
No code changes required:
1. Build and start with `npm run build && NODE_ENV=production npm start`.
2. Raise `MAX_IMAGE_BYTES` and `MAX_INPUT_PIXELS` in `.env` as your server RAM allows.
3. Large `base64` JSON payloads work directly up to `MAX_IMAGE_BYTES` without Vercel's 4.5 MB gateway cap.

---

## Documentation

- **Full Technical & API Reference:** See [DOC.md](file:///c:/MyFolder/VScode/antigravity-chats/image-conv-comp/DOC.md) or visit `/docs` on a running instance.
- **Design Spec & Implementation Plan:** [2026-12-08-image-conv-comp-design.md](file:///c:/MyFolder/VScode/antigravity-chats/image-conv-comp/docs/superpowers/specs/2026-12-08-image-conv-comp-design.md) and [2026-12-08-image-conv-comp.md](file:///c:/MyFolder/VScode/antigravity-chats/image-conv-comp/docs/superpowers/plans/2026-12-08-image-conv-comp.md).
