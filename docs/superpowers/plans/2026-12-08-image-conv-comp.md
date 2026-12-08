# Image Converter & Compressor API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a lean, production-ready TypeScript image converter, resizer, and advanced/auto-tuned compressor API with dual `base64`/`url` (`tmpfiles.org`) input and `base64`/`tmpfiles` output, a human-gated manual playground at `/`, and full API documentation at `/docs`, deployable to Vercel free tier or any Node.js server.

**Architecture:** A single-package TypeScript Hono app runs on Node.js (`src/index.ts` for Vercel serverless, `src/server.ts` for standalone `@hono/node-server`), serving static HTML/JS assets from `public/` and routing image jobs through a single-pass `sharp` (`libvips`) pipeline preceded by magic-byte pre-decoders (`bmp-js`, `decode-ico`, `@jsquash/jxl`). No database or external auth/CAPTCHA API is used; `/api/v1/*` uses constant-time API key auth + allowlisted `CORS_ORIGINS`, while `/` uses `/api/demo/*` gated by a stateless HMAC-signed SVG challenge, honeypot, and warm-instance replay/burst guards.

**Tech Stack:** TypeScript, Node.js, Hono, `@hono/node-server`, `sharp`, `@jsquash/jxl`, `bmp-js`, `decode-ico`, `zod`, `vitest`, `tsx`

**Spec:** [2026-12-08-image-conv-comp-design.md](file:///c:/MyFolder/VScode/antigravity-chats/image-conv-comp/docs/superpowers/specs/2026-12-08-image-conv-comp-design.md)

---

## Global Constraints

- Dual input (`base64` or `url`, mutually exclusive); `https://tmpfiles.org/{id}/{name}` auto-rewrites to `https://tmpfiles.org/dl/{id}/{name}`.
- Dual output (`base64` or `tmpfiles`, `expireSeconds` clamped/validated `60..172800`, default `3600`); `dataUri` omitted unless `includeDataUri: true`.
- Supported input formats: `jpeg`/`jpg`, `png`, `webp`, `avif`, `gif`, `tiff`, `svg`, `heif`/`heic` (where supported by `libvips`), plus `.bmp`, `.ico`, `.jxl`.
- Supported output formats: `auto`, `jpeg`, `png`, `webp`, `avif`, `gif` (single-frame), `tiff`.
- Single-pass processing order only: validate -> decode -> EXIF auto-orient -> resize (`scalePercent` or pixel `width`/`height`/`fit`) -> flatten alpha (only for non-alpha `jpeg`) -> single encode + compression -> metadata control -> no-bloat guard.
- `MAX_IMAGE_BYTES` default `26214400` (`25 MB`), `DEMO_MAX_IMAGE_BYTES` default `10485760` (`10 MB`), `MAX_INPUT_PIXELS` default `64000000` (`64 MP`).
- Zero database, zero Redis, zero external CAPTCHA APIs, and zero API keys anywhere in `public/` or `/api/demo/*`.
- `API_KEYS` and `CHALLENGE_SECRET` required when `NODE_ENV === 'production'`; `CORS_ORIGINS` empty by default and never `*`.
- `vercel.json` must explicitly include `node_modules/sharp/**/*`, `node_modules/@img/**/*`, and `node_modules/@jsquash/**/*` for Vercel Linux x64 deployments.

## Review Focus

1. **Malformed, truncated, or spoofed payloads (e.g., HTML error page returned by a URL, corrupt BMP/ICO/JXL headers, invalid base64):** Must reject cleanly with `400`/`422` JSON `{ ok: false, error }` without uncaught exceptions or leaked stack traces. *(Pinned in Task 4 & Task 6)*
2. **Decompression bombs & oversized streams (tiny compressed image claiming `> 64_000_000` pixels, or chunked HTTP response without `Content-Length` exceeding `limitBytes`):** Must abort streaming/decoding before exhausting RAM and return `413` or `400`. *(Pinned in Task 3 & Task 4)*
3. **SSRF via IPv4-mapped IPv6 (`::ffff:127.0.0.1`), private/link-local DNS results, or HTTP 30x redirects to internal hosts:** Must resolve DNS, verify every address is public, connect using the validated address, and re-validate every redirect hop (`<= 3`). *(Pinned in Task 3)*
4. **Alpha preservation vs JPEG flattening & BMP `ABGR -> RGBA` channel ordering:** Transparent PNG/WebP/AVIF/ICO/BMP inputs must keep crisp alpha in alpha-capable outputs, flatten onto `background` for `jpeg`, and reorder BMP channels cleanly so red/blue never swap. *(Pinned in Task 4 & Task 5)*
5. **Cross-origin security, key isolation & challenge replay:** `public/` and `/api/demo/*` must never reference `API_KEYS`; `/api/v1/*` must reject disallowed `Origin`s without `Access-Control-Allow-Origin`; `/api/demo/process` must reject expired tokens, wrong answers, filled honeypots, and replayed `challengeId`s. *(Pinned in Task 2, Task 6 & Task 7)*

---

### Task 1: Project Scaffolding, Vercel Packaging & Typed Environment Config

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `vercel.json`
- Create: `.env.example`
- Create: `.gitignore`
- Create: `src/lib/env.ts`
- Test: `tests/env.test.ts`

**Interfaces:**
- Produces in `src/lib/env.ts`:
  - `export interface AppConfig { nodeEnv: string; port: number; apiKeys: string[]; corsOrigins: string[]; challengeSecret: string; maxImageBytes: number; demoMaxImageBytes: number; maxInputPixels: number; tmpfilesDefaultExpire: number; }`
  - `export function loadEnv(source?: Record<string, string | undefined>): AppConfig`

- [ ] **Step 1: Initialize git & scaffold project configuration files**

Initialize git (`git init`), create `.gitignore` (`node_modules/`, `dist/`, `.env`, `.vercel/`), `.env.example`, `tsconfig.json` (`ES2022`, `NodeNext`, `strict: true`, `outDir: "dist"`), `vitest.config.ts`, `vercel.json` (rewriting `/((?!api/|health).* )` cleanly or `cleanUrls: true`, routing `/api/(.*)` and `/health` to `src/index.ts`, and setting `functions["src/index.ts"].includeFiles` for `node_modules/sharp/**/*`, `node_modules/@img/**/*`, `node_modules/@jsquash/**/*`), and `package.json` (`type: "module"`, scripts `dev`, `build`, `start`, `typecheck`, `test`, plus `@img/sharp-linux-x64` and `@img/sharp-win32-x64` in `optionalDependencies` aligned with `sharp`).

- [ ] **Step 2: Install dependencies and verify toolchain**

Run: `npm install hono @hono/node-server sharp @jsquash/jxl bmp-js decode-ico zod` and `npm install -D typescript vitest tsx @types/node @types/bmp-js`
Expected: `node_modules/` installed cleanly with exit code 0.

- [ ] **Step 3: Write the failing test for `loadEnv` (`tests/env.test.ts`)**

```ts
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/lib/env.js';

describe('loadEnv', () => {
  it('returns default limits and parses comma-separated keys and origins in non-production', () => {
    const cfg = loadEnv({
      NODE_ENV: 'test',
      API_KEYS: ' key-1 , key-2 ',
      CORS_ORIGINS: 'https://a.example.com, https://b.example.com',
    });
    expect(cfg.apiKeys).toEqual(['key-1', 'key-2']);
    expect(cfg.corsOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(cfg.maxImageBytes).toBe(26214400);
    expect(cfg.demoMaxImageBytes).toBe(10485760);
    expect(cfg.maxInputPixels).toBe(64000000);
    expect(cfg.tmpfilesDefaultExpire).toBe(3600);
    expect(cfg.challengeSecret.length).toBeGreaterThanOrEqual(32);
  });

  it('throws in production when API_KEYS or CHALLENGE_SECRET is missing', () => {
    expect(() => loadEnv({ NODE_ENV: 'production', CHALLENGE_SECRET: 's'.repeat(32) })).toThrow(/API_KEYS/);
    expect(() => loadEnv({ NODE_ENV: 'production', API_KEYS: 'k1' })).toThrow(/CHALLENGE_SECRET/);
  });

  it('rejects wildcard * in CORS_ORIGINS and clamps tmpfilesDefaultExpire', () => {
    expect(() => loadEnv({ NODE_ENV: 'test', CORS_ORIGINS: '*' })).toThrow(/wildcard|\*/i);
    const cfg = loadEnv({ NODE_ENV: 'test', TMPFILES_DEFAULT_EXPIRE: '999999' });
    expect(cfg.tmpfilesDefaultExpire).toBe(172800);
  });
});
```

- [ ] **Step 4: Run test to verify it fails**

Run: `npx vitest run tests/env.test.ts`
Expected: FAIL because `../src/lib/env.js` does not exist.

- [ ] **Step 5: Implement `loadEnv` in `src/lib/env.ts`**

Implement `loadEnv(source = process.env): AppConfig` with numeric positive-int parsing, trimmed CSV parsing, wildcard `*` rejection in `CORS_ORIGINS`, `60..172800` clamping on `TMPFILES_DEFAULT_EXPIRE`, strict error throwing when `NODE_ENV === 'production'` and `API_KEYS` or `CHALLENGE_SECRET` is missing, and a per-process random 32-byte hex ephemeral secret for non-production when `CHALLENGE_SECRET` is omitted.

- [ ] **Step 6: Run test and typecheck to verify pass**

Run: `npx vitest run tests/env.test.ts` and `npm run typecheck`
Expected: PASS (3 tests) and typecheck exits 0.

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts vercel.json .env.example .gitignore src/lib/env.ts tests/env.test.ts docs/superpowers/specs/2026-12-08-image-conv-comp-design.md docs/superpowers/plans/2026-12-08-image-conv-comp.md
git commit -m "chore: scaffold TypeScript Hono project and typed env config"
```

---

### Task 2: Security Primitives — API Key Auth, Allowlisted CORS & Stateless Human Challenge

**Files:**
- Create: `src/lib/auth.ts`
- Test: `tests/auth.test.ts`

**Interfaces:**
- Consumes: `AppConfig` from `src/lib/env.ts`
- Produces in `src/lib/auth.ts`:
  - `export function extractBearerOrHeaderKey(headers: { get(name: string): string | null | undefined }): string | null`
  - `export function verifyApiKey(providedKey: string | null, validKeys: string[]): boolean`
  - `export function resolveAllowedCorsOrigin(origin: string | null | undefined, allowlist: string[]): string | null`
  - `export interface HumanChallengeResponse { token: string; expiresAt: number; svgDataUri: string; }`
  - `export interface ChallengeVerificationResult { ok: boolean; reason?: 'expired' | 'invalid_signature' | 'wrong_answer' | 'honeypot' | 'replayed' | 'rate_limited'; }`
  - `export class HumanChallengeService { constructor(secret: string, opts?: { ttlMs?: number; maxRequestsPerMinute?: number }); createChallenge(): HumanChallengeResponse; verifySubmission(input: { token: string; answer: string; honeypot?: string; clientIp: string; nowMs?: number }): ChallengeVerificationResult; }`

- [ ] **Step 1: Write the failing test (`tests/auth.test.ts`)**

```ts
import { describe, expect, it } from 'vitest';
import {
  extractBearerOrHeaderKey,
  HumanChallengeService,
  resolveAllowedCorsOrigin,
  verifyApiKey,
} from '../src/lib/auth.js';

describe('API key & CORS auth', () => {
  it('validates matching x-api-key or Authorization Bearer using constant-time hashing', () => {
    expect(verifyApiKey('secret-1', ['secret-1', 'secret-2'])).toBe(true);
    expect(verifyApiKey('wrong', ['secret-1'])).toBe(false);
    expect(verifyApiKey(null, ['secret-1'])).toBe(false);
    expect(extractBearerOrHeaderKey(new Headers({ Authorization: 'Bearer abc123' }))).toBe('abc123');
    expect(extractBearerOrHeaderKey(new Headers({ 'x-api-key': 'xyz' }))).toBe('xyz');
  });

  it('allows only exact origins from CORS_ORIGINS', () => {
    expect(resolveAllowedCorsOrigin('https://app.internal', ['https://app.internal'])).toBe('https://app.internal');
    expect(resolveAllowedCorsOrigin('https://evil.com', ['https://app.internal'])).toBeNull();
    expect(resolveAllowedCorsOrigin('https://app.internal', [])).toBeNull();
  });
});

describe('HumanChallengeService', () => {
  it('creates an inline SVG challenge, verifies valid answer once, and blocks replay, expiry, honeypot, and bursts', () => {
    const svc = new HumanChallengeService('test-secret-32-chars-minimum-1234', { ttlMs: 90_000, maxRequestsPerMinute: 2 });
    const ch = svc.createChallenge();
    expect(ch.svgDataUri.startsWith('data:image/svg+xml;base64,')).toBe(true);

    // Decode SVG text to extract arithmetic puzzle (e.g., "14 + 7 = ?") or expose test helper only via SVG parsing
    const svg = Buffer.from(ch.svgDataUri.replace('data:image/svg+xml;base64,', ''), 'base64').toString('utf8');
    const text = svg.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const match = text.match(/(\d+)\s*([+-])\s*(\d+)/);
    expect(match).not.toBeNull();
    const ans = String(match![2] === '+' ? Number(match![1]) + Number(match![3]) : Number(match![1]) - Number(match![3]));

    expect(svc.verifySubmission({ token: ch.token, answer: ans, honeypot: '', clientIp: '1.2.3.4' })).toEqual({ ok: true });
    expect(svc.verifySubmission({ token: ch.token, answer: ans, honeypot: '', clientIp: '1.2.3.4' })).toEqual({
      ok: false,
      reason: 'replayed',
    });

    const ch2 = svc.createChallenge();
    expect(svc.verifySubmission({ token: ch2.token, answer: '99999', honeypot: '', clientIp: '1.2.3.4' }).reason).toBe('wrong_answer');
    expect(svc.verifySubmission({ token: ch2.token, answer: '0', honeypot: 'bot-filled', clientIp: '1.2.3.4' }).reason).toBe('honeypot');
    expect(svc.verifySubmission({ token: ch2.token, answer: '0', honeypot: '', clientIp: '1.2.3.4', nowMs: ch2.expiresAt + 1 }).reason).toBe('expired');

    const ch3 = svc.createChallenge();
    const svg3 = Buffer.from(ch3.svgDataUri.split(',')[1], 'base64').toString('utf8').replace(/<[^>]+>/g, ' ');
    const m3 = svg3.match(/(\d+)\s*([+-])\s*(\d+)/)!;
    const ans3 = String(m3[2] === '+' ? Number(m3[1]) + Number(m3[3]) : Number(m3[1]) - Number(m3[3]));
    expect(svc.verifySubmission({ token: ch3.token, answer: ans3, honeypot: '', clientIp: '9.9.9.9' }).ok).toBe(true);
    const ch4 = svc.createChallenge();
    const svg4 = Buffer.from(ch4.svgDataUri.split(',')[1], 'base64').toString('utf8').replace(/<[^>]+>/g, ' ');
    const m4 = svg4.match(/(\d+)\s*([+-])\s*(\d+)/)!;
    const ans4 = String(m4[2] === '+' ? Number(m4[1]) + Number(m4[3]) : Number(m4[1]) - Number(m4[3]));
    expect(svc.verifySubmission({ token: ch4.token, answer: ans4, honeypot: '', clientIp: '9.9.9.9' }).ok).toBe(true);
    const ch5 = svc.createChallenge();
    expect(svc.verifySubmission({ token: ch5.token, answer: '1', honeypot: '', clientIp: '9.9.9.9' }).reason).toBe('rate_limited');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/auth.test.ts`
Expected: FAIL with missing module `../src/lib/auth.js`.

- [ ] **Step 3: Implement `src/lib/auth.ts`**

Use `node:crypto` (`createHash`, `createHmac`, `randomUUID`, `randomInt`, `timingSafeEqual`). Hash both candidate and expected keys with SHA-256 before `timingSafeEqual` so key lengths never leak. Render a distorted inline SVG arithmetic puzzle (`a + b` or `a - b` where `a >= b`, rendered with randomized transform jitter and SVG noise paths/lines so bots can't blindly regex trivial templates while keeping digits visually legible to humans and extractable in unit tests), sign `base64url({ id, answerHash, exp })` with HMAC-SHA256, and track warm-instance `usedChallengeIds` + per-IP sliding window timestamps with periodic pruning.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run tests/auth.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/auth.ts tests/auth.test.ts
git commit -m "feat: add constant-time API auth, allowlisted CORS, and stateless SVG challenge"
```

---

### Task 3: SSRF-Safe Image Fetcher & `tmpfiles.org` Integration

**Files:**
- Create: `src/lib/fetch-image.ts`
- Create: `src/lib/tmpfiles.ts`
- Test: `tests/transport.test.ts`

**Interfaces:**
- Produces in `src/lib/fetch-image.ts`:
  - `export function normalizeTmpfilesUrl(rawUrl: string): string`
  - `export function isPublicIp(ip: string): boolean`
  - `export class TransportError extends Error { constructor(public readonly status: number, public readonly code: string, message: string); }`
  - `export interface FetchRemoteImageOptions { maxBytes: number; timeoutMs?: number; maxRedirects?: number; lookupFn?: typeof dns.lookup; fetchFn?: typeof fetch; }`
  - `export function fetchRemoteImage(rawUrl: string, opts: FetchRemoteImageOptions): Promise<{ buffer: Buffer; finalUrl: string; contentType: string | null }>`
- Produces in `src/lib/tmpfiles.ts`:
  - `export interface TmpfilesUploadResult { url: string; directUrl: string; expiresInSeconds: number; }`
  - `export function uploadToTmpfiles(buffer: Buffer, filename: string, mimeType: string, expireSeconds?: number, fetchFn?: typeof fetch): Promise<TmpfilesUploadResult>`

- [ ] **Step 1: Write the failing test (`tests/transport.test.ts`)**

Test:
- `normalizeTmpfilesUrl('https://tmpfiles.org/123456/photo.png')` -> `'https://tmpfiles.org/dl/123456/photo.png'`, leaves `https://tmpfiles.org/dl/123456/photo.png` and `https://example.com/a.png` untouched.
- `isPublicIp` rejects `127.0.0.1`, `10.0.0.1`, `172.16.0.5`, `192.168.1.1`, `169.254.169.254`, `100.64.0.1`, `0.0.0.0`, `::1`, `fe80::1`, `fc00::1`, and IPv4-mapped IPv6 `::ffff:127.0.0.1` / `::ffff:169.254.169.254`, while accepting `8.8.8.8` and `2606:4700:4700::1111`.
- `fetchRemoteImage` rejects embedded credentials (`https://user:pass@example.com/a.png`), non-HTTP(S) schemes (`file://`), DNS resolutions returning private IPs, redirects (`302`) pointing to private IPs or exceeding `maxRedirects`, and chunked streams exceeding `maxBytes` (aborting early with status `413`).
- `uploadToTmpfiles` posts `multipart/form-data` with `file` and clamped `expire` (`60..172800`) to `https://tmpfiles.org/api/v1/upload`, parses `{ status: 'success', data: { url } }`, and returns `{ url, directUrl, expiresInSeconds }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/transport.test.ts`
Expected: FAIL with missing modules.

- [ ] **Step 3: Implement `src/lib/fetch-image.ts` and `src/lib/tmpfiles.ts`**

In `fetch-image.ts`, resolve DNS with `lookupFn(..., { all: true })` (defaulting to `dns.lookup`), validate every IP via `isPublicIp()`, and use a custom Node `http`/`https` (or `undici` custom `connect`/`lookup`) request locked to the validated IP + original `Host` header & SNI `servername` so DNS rebinding cannot occur between lookup and TCP connect; disable auto-redirects and loop up to `maxRedirects` (`3`) re-validating each `Location` target; enforce `timeoutMs` (`10_000`) and abort the response stream immediately when accumulated chunk bytes exceed `maxBytes`. In `tmpfiles.ts`, construct `FormData` with `Blob` + `expire`, post with `AbortSignal.timeout(15_000)`, validate response shape, and compute `directUrl` via `normalizeTmpfilesUrl()`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run tests/transport.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/fetch-image.ts src/lib/tmpfiles.ts tests/transport.test.ts
git commit -m "feat: add SSRF-hardened image fetcher and tmpfiles.org upload client"
```

---

### Task 4: Magic-Byte Sniffer & BMP / ICO / JXL / Native Decoder (`src/lib/decode.ts`)

**Files:**
- Create: `src/lib/decode.ts`
- Test: `tests/decode.test.ts`

**Interfaces:**
- Consumes: `sharp`, `bmp-js`, `decode-ico`, `@jsquash/jxl`
- Produces in `src/lib/decode.ts`:
  - `export type InputFormat = 'jpeg' | 'png' | 'webp' | 'avif' | 'gif' | 'tiff' | 'svg' | 'heif' | 'bmp' | 'ico' | 'jxl';`
  - `export interface DecodedInput { sharpInput: sharp.Sharp; detectedFormat: InputFormat; width: number; height: number; hasAlpha: boolean; orientation: number; hasSensitiveMetadata: boolean; rawInputBytes: number; isNativeSharp: boolean; }`
  - `export function sniffImageFormat(buffer: Buffer): InputFormat | null`
  - `export function decodeToSharp(buffer: Buffer, maxInputPixels: number): Promise<DecodedInput>`

- [ ] **Step 1: Write the failing test (`tests/decode.test.ts`)**

Test:
- Magic-byte detection for `jpeg`, `png`, `webp`, `gif`, `tiff`, `bmp`, `ico`, `jxl` (both `FF 0A` codestream and ISOBMFF `JXL ` box), `svg`, and returns `null` for plain HTML/text (`<html><body>error</body></html>`).
- Decoding a synthetic RGBA `.bmp` (constructed with known red `[255, 0, 0, 255]` and transparent `[0, 0, 0, 0]` or blue pixels; `bmp-js` expects ABGR buffer for encoding) produces exact RGBA pixel values through `sharp` without swapped red/blue channels!
- Decoding a multi-icon `.ico` (16x16 + 64x64 PNG-encoded layers, constructed in test) automatically picks the `64x64` layer and preserves transparency (`hasAlpha: true`).
- Decoding a real `.jxl` buffer (encoded in test via `@jsquash/jxl` `encode()`) yields accurate dimensions and pixel buffer through `decodeToSharp`.
- Decompression bomb / oversized dimension check (`maxInputPixels: 100` on a `20x20` PNG) and corrupt truncated BMP/ICO/HTML payload throw a clean `400`/`422` `DecodeError` rather than crashing.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/decode.test.ts`
Expected: FAIL because `../src/lib/decode.js` does not exist.

- [ ] **Step 3: Implement `src/lib/decode.ts`**

Inspect magic bytes strictly from `Buffer` contents.
- For `bmp`: decode with `bmp-js`, check `width * height <= maxInputPixels`, convert `bmp-js`'s `ABGR` byte order `[A, B, G, R]` into `RGBA` `[R, G, B, A]`, and pass `{ raw: { width, height, channels: 4 } }` to `sharp`.
- For `ico`: parse layers via `decode-ico`, sort by `(width * height)` descending then `bpp` descending, check pixel cap, and pass either PNG buffer (if `layer.type === 'png'`) or RGBA raw buffer to `sharp`.
- For `jxl`: initialize/run `@jsquash/jxl` decoder (lazy-loading its `.wasm` safely from `node_modules/@jsquash/jxl/codec/dec/jxl_dec.wasm` via `fs.readFile` fallback if default `fetch` in Node fails!), check pixel cap, and feed `{ raw: { width, height, channels: 4 } }` to `sharp`.
- For native `sharp` inputs (`jpeg`, `png`, `webp`, `avif`, `gif`, `tiff`, `svg`, `heif`): initialize `sharp(buffer, { limitInputPixels: maxInputPixels, failOn: 'truncated' })`, read `.metadata()`, and wrap decode failures in `DecodeError(422, 'INVALID_IMAGE', ...)`.
- Compute `hasSensitiveMetadata = Boolean(meta.exif || meta.xmp || meta.iptc)`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run tests/decode.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/decode.ts tests/decode.test.ts
git commit -m "feat: add magic-byte sniffer and BMP/ICO/JXL/native image decoders"
```

---

### Task 5: Single-Pass Processing Pipeline, Auto-Optimize & `targetSizeKb` Search

**Files:**
- Create: `src/lib/pipeline.ts`
- Test: `tests/pipeline.test.ts`

**Interfaces:**
- Consumes: `DecodedInput`, `InputFormat` from `src/lib/decode.ts`
- Produces in `src/lib/pipeline.ts`:
  - `export type OutputFormat = 'auto' | 'jpeg' | 'png' | 'webp' | 'avif' | 'gif' | 'tiff';`
  - `export type ConcreteFormat = Exclude<OutputFormat, 'auto'>;`
  - `export interface ProcessRequestOptions { format?: OutputFormat; mode?: 'auto' | 'manual'; resize?: { scalePercent?: number; width?: number; height?: number; fit?: 'inside' | 'cover' | 'contain' | 'fill' | 'outside'; withoutEnlargement?: boolean }; options?: { quality?: number; targetSizeKb?: number; lossless?: boolean; nearLossless?: boolean; effort?: number; mozjpeg?: boolean; progressive?: boolean; chromaSubsampling?: '4:2:0' | '4:4:4'; palette?: boolean; colours?: number; compressionLevel?: number; dither?: number; alphaQuality?: number; smartSubsample?: boolean; webpPreset?: 'default' | 'photo' | 'picture' | 'drawing' | 'icon' | 'text'; tiffCompression?: 'lzw' | 'deflate' | 'jpeg' | 'webp'; stripMetadata?: boolean; autoOrient?: boolean; background?: string; }; }`
  - `export interface ProcessResult { buffer: Buffer; mimeType: string; outputFormat: ConcreteFormat; width: number; height: number; hasAlpha: boolean; input: { format: InputFormat; width: number; height: number; bytes: number; hasAlpha: boolean }; savingsPercent: number; pipeline: string[]; sizeGuardTriggered: boolean; targetSizeReached?: boolean; appliedParams: Record<string, unknown>; }`
  - `export function processImageBuffer(inputBuffer: Buffer, params: ProcessRequestOptions, maxInputPixels: number): Promise<ProcessResult>`

- [ ] **Step 1: Write the failing test (`tests/pipeline.test.ts`)**

Test:
1. **Single-pass resize (`scalePercent` & pixel `width`/`height`) + format conversion:** 200x100 PNG resized by `scalePercent: 50` -> 100x50 WebP; `scalePercent: 150` enlarges to 300x150 even when default `withoutEnlargement` is true.
2. **Transparency preservation & JPEG flattening:** Transparent RGBA PNG converted to `webp`, `avif`, `png`, and `gif` keeps `hasAlpha: true` and transparent pixel `(0,0)` alpha `0`; converted to `jpeg` with `background: '#00ff00'` yields `hasAlpha: false` and green flattened pixel `(0,0)`.
3. **Auto-Optimize (`mode: 'auto'`, `format: 'auto'`) size-first & No-Bloat Guard:**
   - Uncompressed/large PNG or JPEG shrinks noticeably in `auto` mode.
   - Already-tiny AVIF (`format: 'auto'`, no resize, no EXIF/orientation) does **not** inflate into a larger WebP—either stays AVIF or triggers `sizeGuardTriggered: true` returning compact bytes.
   - When `stripMetadata: true` (default) and input JPEG has EXIF metadata or `orientation: 6`, No-Bloat raw passthrough does **not** return unstripped/sideways raw bytes (output has EXIF removed and upright dimensions).
4. **Explicit `options` override in `mode: 'auto'`:** Passing `mode: 'auto'` + `options: { quality: 40 }` produces smaller output than `quality: 90`, and `lossless: true` disables the No-Bloat Guard.
5. **`targetSizeKb` binary search:** Compress a noisy 400x400 synthetic photo PNG/JPEG with `format: 'jpeg'`, `targetSizeKb: 15` -> produces JPEG `<= 15 * 1024` bytes with `targetSizeReached: true`; impossible target like `targetSizeKb: 1` returns smallest quality-25 output with `targetSizeReached: false`.
6. **All 6 output formats (`jpeg`, `png`, `webp`, `avif`, `gif`, `tiff`)** succeed cleanly from a single input.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/pipeline.test.ts`
Expected: FAIL because `../src/lib/pipeline.js` does not exist.

- [ ] **Step 3: Implement `src/lib/pipeline.ts`**

Build a fresh `sharp` transform chain per encode pass (remember `sharp` pipelines consume/lock cleanly per encode or `.clone()`—cloning from the decoded+oriented+resized `sharp` base lets `targetSizeKb` binary search or PNG palette-vs-lossless comparison run without re-decoding or re-resizing!).
- Compute post-EXIF-orientation dimensions (`orientation >= 5 && orientation <= 8` swaps `width` & `height`) before calculating `scalePercent` target dimensions.
- Apply `.rotate()` when `autoOrient !== false`, `.resize(...)`, `.flatten(...)` only for `jpeg`, `.keepMetadata()` only when `stripMetadata === false`.
- Merge `auto` defaults with user `options`; run PNG palette-vs-lossless check in `auto` mode when PNG is requested; run `targetSizeKb` binary search across `[25..95]` (6 steps max); apply `format: 'auto'` size-first fallback and privacy/orientation-safe No-Bloat Guard.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run tests/pipeline.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/pipeline.ts tests/pipeline.test.ts
git commit -m "feat: add single-pass image optimization, resize, format conversion, and targetSizeKb pipeline"
```

---

### Task 6: HTTP API App, Validation Schemas & Server Entrypoints

**Files:**
- Create: `src/schemas.ts`
- Create: `src/app.ts`
- Create: `src/index.ts`
- Create: `src/server.ts`
- Test: `tests/api.test.ts`

**Interfaces:**
- Consumes: `loadEnv` (`env.ts`), `auth.ts`, `fetch-image.ts`, `tmpfiles.ts`, `pipeline.ts`
- Produces:
  - `src/schemas.ts`: `export const ProcessInputSchema`, `export const DemoProcessSchema`, `export type ProcessPayload`
  - `src/app.ts`: `export function createApp(deps?: { config?: AppConfig; challengeService?: HumanChallengeService; fetchFn?: typeof fetch; lookupFn?: ... }): Hono`
  - `src/index.ts`: `export default createApp()` (Vercel serverless entry)
  - `src/server.ts`: runs `serve({ fetch: app.fetch, port: config.port })` with `@hono/node-server/serve-static` for `./public`

- [ ] **Step 1: Write the failing test (`tests/api.test.ts`)**

Test against `createApp({ config, fetchFn, lookupFn })`:
1. `GET /health` returns `200` with `{ ok: true, limits: { maxImageBytes, demoMaxImageBytes, maxInputPixels } }`.
2. `POST /api/v1/process` rejects missing/invalid API key with `401`, rejects unconfigured `API_KEYS` in production-like config with `503`.
3. `OPTIONS /api/v1/process` and `POST /api/v1/process` enforce `CORS_ORIGINS` strictly (echoes `Access-Control-Allow-Origin` for allowlisted origin, omits it for unlisted origin).
4. `POST /api/v1/process` validates schema (`base64` + `url` together -> `400`, `scalePercent` + `width` together -> `400`, invalid base64 -> `400`), rejects oversized `Content-Length` (`413`), processes valid `base64` PNG -> `webp` returning `{ ok: true, output: { type: 'base64', base64, ... } }` without duplicating `dataUri` unless `includeDataUri: true`.
5. `POST /api/v1/process` with `url` + `output: 'tmpfiles'` calls mocked `fetchFn` for download and `uploadToTmpfiles` returning `{ type: 'tmpfiles', url, directUrl, expiresInSeconds }`.
6. `GET /api/demo/challenge` + `POST /api/demo/process` works without API key when solved with valid answer + empty honeypot, rejects wrong answer (`403`), rejects replay (`403`), and enforces `demoMaxImageBytes` (`413`).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/api.test.ts`
Expected: FAIL because `../src/app.js` does not exist.

- [ ] **Step 3: Implement `src/schemas.ts`, `src/app.ts`, `src/index.ts`, and `src/server.ts`**

- In `src/schemas.ts`, define `zod` schemas enforcing exact mutual exclusions (`base64` XOR `url`; `resize.scalePercent` vs `resize.width`/`height`), `expireSeconds` `60..172800`, bounded `width`/`height` (`1..16384`), `quality` (`1..100`), `targetSizeKb` (`1..100000`), and `DemoProcessSchema` extending with `challenge: { token, answer, honeypot }`.
- In `src/app.ts`, add clean security headers (`X-Content-Type-Options: nosniff`), CORS middleware scoped strictly to `/api/v1/*`, early `Content-Length` check (`> maxBytes * 1.45` -> `413`), base64 decoder stripping optional `data:image/...;base64,` prefix and strictly validating base64 encoding/length, sanitized JSON error handler (`app.onError`), and unified `handleProcessRequest` shared between `/api/v1/process` and `/api/demo/process`.
- In `src/index.ts`, export default `createApp()`.
- In `src/server.ts`, serve `public/*` via `serveStatic`, mount `createApp()`, and start listening on `config.port` (plus clean fallback route `/docs` -> `public/docs.html`).

- [ ] **Step 4: Run test and typecheck to verify pass**

Run: `npx vitest run tests/api.test.ts` and `npm run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/schemas.ts src/app.ts src/index.ts src/server.ts tests/api.test.ts
git commit -m "feat: add Hono API routes, zod validation, CORS allowlist, and server entries"
```

---

### Task 7: Human-Gated Playground UI (`/`), Full API Docs (`/docs`) & E2E Security Check

**Files:**
- Create: `public/styles.css`
- Create: `public/index.html`
- Create: `public/app.js`
- Create: `public/docs.html`
- Create: `tests/web.test.ts`

**Interfaces:**
- Consumes: `GET /api/demo/challenge`, `POST /api/demo/process`, `GET /health`
- Produces: Static human UI (`/`), API reference (`/docs`), and test verifying zero API-key leakage & valid UI/docs wiring.

- [ ] **Step 1: Write the failing test (`tests/web.test.ts`)**

Test:
- Read all files in `public/` (`index.html`, `docs.html`, `app.js`, `styles.css`) and assert NONE contain `API_KEYS`, `x-api-key` hardcodes/secrets, or call `/api/v1/process` from `app.js` (confirming `app.js` strictly calls `/api/demo/challenge` and `/api/demo/process`).
- Assert `public/index.html` contains upload/URL inputs, Auto vs Manual mode controls, resize `%` and pixel controls, output format selector (`auto`, `jpeg`, `png`, `webp`, `avif`, `gif`, `tiff`), output type (`base64`, `tmpfiles`), honeypot field, and challenge answer input.
- Assert `public/docs.html` documents `/api/v1/process`, `x-api-key` / `Authorization: Bearer`, `CORS_ORIGINS`, Vercel 4.5 MB limit & `tmpfiles.org` bypass, all request parameters, and `curl`, JavaScript `fetch`, and Python `requests` examples.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/web.test.ts`
Expected: FAIL because `public/` files do not exist.

- [ ] **Step 3: Implement `public/styles.css`, `public/index.html`, `public/app.js`, and `public/docs.html`**

- **`public/styles.css`**: Clean, responsive dark/slate engineering UI with clear contrast, two-column desktop layout (controls left, live before/after preview + result right), compact slider/input styling, and readable code blocks for `/docs`.
- **`public/index.html` + `public/app.js`**:
  - Tabbed input: File drag-and-drop/picker (client reads as `base64`, warns nicely if payload approaches Vercel's 4.5 MB JSON cap when `output` is `base64`) OR Image URL / `tmpfiles.org` URL input.
  - Mode toggle: **Auto Optimize (Default)** vs **Manual Advanced** (format, quality, `targetSizeKb`, `mozjpeg`, progressive, chroma subsampling, PNG palette/colours/compression, WebP `alphaQuality`/nearLossless/preset, AVIF effort, resize `%` vs pixel `width`/`height`/`fit`/`withoutEnlargement`, metadata strip/keep, autoOrient, transparency flatten background, output `base64` vs `tmpfiles`).
  - Human check box: loads `/api/demo/challenge` SVG image + refresh button + answer input + hidden CSS-offscreen honeypot field (`tabindex="-1"`, `autocomplete="off"`), auto-refreshes challenge after submission.
  - Result panel: before vs after dimensions, byte sizes, savings %, format badge, visual preview, download button, copy `base64` / `dataUri` / `tmpfiles` direct URL buttons.
- **`public/docs.html`**: Complete structured API docs covering Authentication (`x-api-key`, `Authorization: Bearer`), CORS (`CORS_ORIGINS` security guidance), Payload Limits (`4.5 MB` Vercel JSON cap vs `tmpfiles.org` bypass + `MAX_IMAGE_BYTES`), full request/response schema tables, Auto-Optimize vs Manual behavior, error codes (`400`, `401`, `413`, `422`, `429`, `502`, `503`), and copyable `curl`, JavaScript `fetch`, and Python `requests` examples.

- [ ] **Step 4: Run full test suite, build, and local smoke check**

Run: `npx vitest run`, `npm run typecheck`, `npm run build`
Expected: ALL tests across `tests/*.test.ts` PASS, typecheck exits 0, `dist/` compiles cleanly.

- [ ] **Step 5: Commit**

```bash
git add public/styles.css public/index.html public/app.js public/docs.html tests/web.test.ts
git commit -m "feat: add human-gated playground UI and complete API documentation"
```

---

## Self-Review Check (Plan vs Spec)

- **Spec coverage:** Every requirement in the design spec (`env.ts`, `auth.ts` with CORS + zero key leakage + HMAC SVG challenge, `fetch-image.ts` SSRF + `tmpfiles` `/dl/` normalizer, `tmpfiles.ts` uploader, `decode.ts` BMP/ICO/JXL/native decoders, `pipeline.ts` single-pass resize/flatten/auto-optimize/manual/`targetSizeKb`/no-bloat guard, `app.ts`/`index.ts`/`server.ts`, `public/` UI & `/docs`, `vercel.json` packaging) maps directly to Tasks 1–7.
- **Type consistency:** `loadEnv`, `AppConfig`, `HumanChallengeService`, `fetchRemoteImage`, `normalizeTmpfilesUrl`, `uploadToTmpfiles`, `decodeToSharp`, `processImageBuffer`, `createApp` match exact signatures across `Interfaces` blocks.
- **Review Focus coverage:** All 5 high-risk edge cases have dedicated assertions in Tasks 2, 3, 4, 5, 6, and 7.
