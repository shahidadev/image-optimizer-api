# imgBB, Custom Webhook Upload, Naming & ICO/JXL Output Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `tmpfiles.org` completely with `imgBB` (`output: "imgbb"` returning the full official imgBB JSON), add SSRF-hardened custom authenticated endpoint uploads (`output: "webhook"` with headers/cookies), add custom image `name` support, and add optimized `.ico` and `.jxl` output encoding across `/api/v1/process`, `/api/demo/process`, `/`, `/docs`, `README.md`, and `DOC.md`.

**Architecture:** Extract DNS/IP-pinning SSRF logic in `src/lib/fetch-image.ts` into a shared `requestPublicUrl()` helper reused by both remote image fetching (`GET`, max 3 redirects) and custom webhook uploads (`POST`/`PUT`, redirects blocked). Replace `src/lib/tmpfiles.ts` with `src/lib/imgbb.ts`, extend `src/lib/pipeline.ts` with a zero-dependency PNG-in-ICO packer and `@jsquash/jxl/encode.js` WASM encoder, and wire all new inputs/outputs through `src/schemas.ts`, `src/app.ts`, `public/`, `README.md`, and `DOC.md`.

**Tech Stack:** TypeScript, Node.js, Hono, `sharp`, `@jsquash/jxl`, `bmp-js`, `decode-ico`, `zod`, `vitest`

**Spec:** [2026-12-09-imgbb-webhook-ico-jxl-design.md](file:///c:/MyFolder/VScode/antigravity-chats/image-conv-comp/docs/superpowers/specs/2026-12-09-imgbb-webhook-ico-jxl-design.md)

---

## Global Constraints

- Remove `tmpfiles.org` completely (`src/lib/tmpfiles.ts`, `normalizeTmpfilesUrl`, `expireSeconds`, `TMPFILES_DEFAULT_EXPIRE`, and all UI/doc mentions). Input `url` accepts direct `http(s)` image URLs only.
- Never hardcode `IMGBB_API_KEY` in committed source files, `.env.example`, or `public/`; configure via env (`IMGBB_API_KEY`) or optional caller override (`imgbb.apiKey`).
- `output`: `'base64' | 'imgbb' | 'webhook'` (default `'base64'`); `imgbb` enforces `33_554_432` bytes (32 MiB) max and returns full official `{ data, success, status }` JSON verbatim inside `output.imgbb`.
- `output: "webhook"` uses shared SSRF validation + IP-pinning (`allowRedirects: false`), rejects CRLF (`\r`/`\n`) and unsafe headers (`host`, `content-length`, `transfer-encoding`, `connection`, `content-type` for `multipart`), caps target response reads at `16_384` bytes, and maps upstream `>= 400` to `502` with target status/body details.
- Output formats include `'ico'` (`image/x-icon`, max 256×256 per ICO spec, optional `icoSizes` 1..6 unique ints `1..256`) and `'jxl'` (`image/jxl`, `@jsquash/jxl/encode.js` WASM, `auto` `quality: 78, effort: 4`).
- All new features work identically on both `POST /api/v1/process` and `POST /api/demo/process` (`/`), while keeping `API_KEYS` and `IMGBB_API_KEY` completely hidden from `public/`.

## Review Focus

1. **Webhook header/cookie injection & upload SSRF/redirect leakage (`\r\n` headers, `Host`/`Content-Length`/`Content-Type` overrides, private DNS, or `302` redirect on `POST`/`PUT`):** Must reject with `400`/`502` before connecting or leaking body/cookies. *(Pinned in Task 1 & Task 2)*
2. **`imgBB` key leakage & 32 MiB boundary:** Error paths when `api.imgbb.com` returns 4xx/5xx or times out must sanitize messages without leaking `apiKey`; `> 33_554_432` bytes must reject `413` before network upload; missing key returns `503 IMGBB_NOT_CONFIGURED`; `public/` must never contain `IMGBB_API_KEY`. *(Pinned in Task 2, Task 4 & Task 5)*
3. **`.ico` 256×256 spec overflow & multi-size alpha transparency:** Large images (e.g., `600x300`) converted to `ico` without `icoSizes` must auto-fit `<= 256x256`; multi-size `icoSizes: [16, 48, 256]` must preserve alpha and decode cleanly via `decode-ico`. *(Pinned in Task 3)*
4. **`.jxl` WASM output buffer slicing & compiled Node ESM loading:** `@jsquash/jxl/encode.js` must return exact compressed `.jxl` bytes (not the Emscripten WASM heap) and succeed inside compiled `dist/lib/pipeline.js` under `node --input-type=module`. *(Pinned in Task 3 & Task 4)*
5. **`name` path traversal sanitization & complete `tmpfiles` removal:** `name: "../../evil.png"` must sanitize safely (`evil.webp` / `processed.webp`) without directory traversal, and `tmpfiles.org` share URLs must NOT rewrite to `/dl/`. *(Pinned in Task 1, Task 3 & Task 5)*

---

### Task 1: Replace `tmpfiles` Env/Transport & Extract Shared SSRF `requestPublicUrl` Core

**Files:**
- Delete: `src/lib/tmpfiles.ts`
- Modify: `src/lib/env.ts`
- Modify: `src/lib/fetch-image.ts`
- Modify: `.env.example`
- Modify: `tests/env.test.ts`
- Modify: `tests/transport.test.ts`

**Interfaces:**
- Produces in `src/lib/env.ts`:
  - `export interface AppConfig { nodeEnv: string; port: number; apiKeys: string[]; corsOrigins: string[]; challengeSecret: string; maxImageBytes: number; demoMaxImageBytes: number; maxInputPixels: number; imgbbApiKey?: string; imgbbDefaultExpiration?: number; }`
  - `export function loadEnv(source?: Record<string, string | undefined>): AppConfig`
- Produces in `src/lib/fetch-image.ts`:
  - `export class TransportError extends Error { constructor(public readonly status: number, public readonly code: string, message: string, public readonly details?: unknown); }`
  - `export interface PublicRequestOptions { method?: 'GET' | 'POST' | 'PUT'; headers?: Record<string, string>; body?: Buffer; maxResponseBytes: number; timeoutMs?: number; allowRedirects?: boolean; maxRedirects?: number; lookupFn?: LookupAllFn; fetchFn?: typeof fetch; }`
  - `export interface PublicResponseResult { status: number; ok: boolean; finalUrl: string; headers: Headers; buffer: Buffer; truncated: boolean; }`
  - `export function requestPublicUrl(rawUrl: string, opts: PublicRequestOptions): Promise<PublicResponseResult>`
  - `export function fetchRemoteImage(rawUrl: string, opts: FetchRemoteImageOptions): Promise<{ buffer: Buffer; finalUrl: string; contentType: string | null }>`

- [ ] **Step 1: Write failing tests in `tests/env.test.ts` and `tests/transport.test.ts`**

Update `tests/env.test.ts` to verify `imgbbApiKey` parsing, `IMGBB_DEFAULT_EXPIRATION` clamping (`60..15552000`), and absence of `tmpfilesDefaultExpire`.
Update `tests/transport.test.ts` to remove `normalizeTmpfilesUrl` and `uploadToTmpfiles` tests, verify `https://tmpfiles.org/1234/test.png` is fetched literally without `/dl/` rewriting, and test `requestPublicUrl()` blocking `302` redirects when `allowRedirects: false` (`502 WEBHOOK_REDIRECT_BLOCKED`) and returning `{ status, buffer, truncated: true }` when a response exceeds `maxResponseBytes` under `POST`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/env.test.ts tests/transport.test.ts`
Expected: FAIL because `loadEnv` returns `tmpfilesDefaultExpire`, `requestPublicUrl` is missing, and `normalizeTmpfilesUrl` still rewrites URLs.

- [ ] **Step 3: Delete `src/lib/tmpfiles.ts` and update `src/lib/env.ts`, `.env.example`, and `src/lib/fetch-image.ts`**

- Delete `src/lib/tmpfiles.ts`.
- Update `src/lib/env.ts` & `.env.example`: replace `tmpfilesDefaultExpire` with `imgbbApiKey?: string` and `imgbbDefaultExpiration?: number` (clamped `60..15552000` when provided).
- In `src/lib/fetch-image.ts`: remove `normalizeTmpfilesUrl`; add `details?: unknown` to `TransportError`; implement `requestPublicUrl(rawUrl, opts)` extracting `resolveAndValidateHost()` and `pinnedNodeFetch()` (`method`, `headers`, `body`), rejecting `3xx` when `allowRedirects === false` (`502 WEBHOOK_REDIRECT_BLOCKED`), and keeping `fetchRemoteImage()` as a thin wrapper (`allowRedirects: true`, non-2xx -> `502 UPSTREAM_ERROR`, truncated stream > `maxBytes` -> `413 PAYLOAD_TOO_LARGE`, empty body -> `400 EMPTY_IMAGE`).

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `npx vitest run tests/env.test.ts tests/transport.test.ts` and `npm run typecheck`
Expected: PASS (`env.test.ts`, `transport.test.ts`; note `src/app.ts` may fail typecheck until Task 4 if it still imports `tmpfiles.js`—run `npx vitest run tests/env.test.ts tests/transport.test.ts` and verify both test files pass).

- [ ] **Step 5: Commit**

```bash
git add -A src/lib/env.ts src/lib/fetch-image.ts src/lib/tmpfiles.ts .env.example tests/env.test.ts tests/transport.test.ts
git commit -m "refactor: replace tmpfiles env/normalizer with imgbb config and shared SSRF requestPublicUrl"
```

---

### Task 2: `imgBB` Upload Client (`src/lib/imgbb.ts`) & Custom Webhook Client (`src/lib/webhook.ts`)

**Files:**
- Create: `src/lib/imgbb.ts`
- Create: `src/lib/webhook.ts`
- Create: `tests/upload.test.ts`

**Interfaces:**
- Consumes: `requestPublicUrl`, `TransportError`, `LookupAllFn` from `src/lib/fetch-image.ts`
- Produces in `src/lib/imgbb.ts`:
  - `export const IMGBB_MAX_BYTES = 33_554_432;`
  - `export interface ImgbbApiResponse { data: Record<string, unknown>; success: boolean; status: number; }`
  - `export function uploadToImgbb(opts: { buffer: Buffer; filename: string; name: string; mimeType: string; apiKey: string; expiration?: number; fetchFn?: typeof fetch }): Promise<ImgbbApiResponse>`
- Produces in `src/lib/webhook.ts`:
  - `export interface WebhookTargetOptions { url: string; method?: 'POST' | 'PUT'; payloadFormat?: 'multipart' | 'binary' | 'json'; fileFieldName?: string; extraFields?: Record<string, string>; headers?: Record<string, string>; cookie?: string; timeoutMs?: number; }`
  - `export interface WebhookUploadResult { url: string; method: 'POST' | 'PUT'; payloadFormat: 'multipart' | 'binary' | 'json'; status: number; contentType: string | null; truncated: boolean; body: unknown; }`
  - `export function uploadToWebhook(opts: { target: WebhookTargetOptions; image: { buffer: Buffer; filename: string; name: string; format: string; mimeType: string; width: number; height: number }; lookupFn?: LookupAllFn; fetchFn?: typeof fetch }): Promise<WebhookUploadResult>`

- [ ] **Step 1: Write the failing test (`tests/upload.test.ts`)**

Test:
- `uploadToImgbb`: rejects `buffer.length > 33_554_432` with `413`; sends `POST https://api.imgbb.com/1/upload` with `FormData` (`key`, `image` Blob with `filename`, `name`, `expiration` clamped `60..15552000`); returns full `{ data, success, status }` JSON verbatim; redacts `apiKey` on upstream errors (even if error body contains key).
- `uploadToWebhook`:
  - Default `multipart` (`POST`, field `file`, `extraFields`, custom `headers`, `cookie`) serializes valid `multipart/form-data` with `Content-Type` boundary and sends through `requestPublicUrl`.
  - `binary` defaults to `PUT` with raw bytes + `Content-Type: image/webp` + `X-Image-Filename`.
  - `json` sends `{ ...extraFields, name, filename, format, mimeType, bytes, width, height, base64 }`.
  - Rejects CRLF in headers/cookie (`400`), rejects forbidden `Host`/`Content-Length`/`Transfer-Encoding`/`Connection` headers (`400`), rejects `content-type` override on `multipart` (`400`), rejects SSRF private IPs (`400`) & upload redirects (`502`), and maps upstream `403` to `502 WEBHOOK_UPSTREAM_ERROR` with `{ targetStatus: 403, targetBody }`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/upload.test.ts`
Expected: FAIL because `src/lib/imgbb.ts` and `src/lib/webhook.ts` do not exist.

- [ ] **Step 3: Implement `src/lib/imgbb.ts` and `src/lib/webhook.ts`**

- In `src/lib/imgbb.ts`: check `buffer.length <= IMGBB_MAX_BYTES`; construct `FormData` (`key`, `image`, `name`, optional clamped `expiration`); `POST https://api.imgbb.com/1/upload` with `AbortSignal.timeout(20_000)`; redact `apiKey` from any error text before throwing `TransportError`; validate `{ success: true, data }` response and return full official JSON verbatim.
- In `src/lib/webhook.ts`: validate/sanitize headers & `cookie` (reject CRLF, block `host`, `content-length`, `transfer-encoding`, `connection`, and `content-type` when `payloadFormat === 'multipart'`); serialize `multipart` body cleanly via `new Request('http://internal', { method: 'POST', body: formData })` `.arrayBuffer()` + exact `content-type`; serialize `binary` / `json`; call `requestPublicUrl(target.url, { method, headers, body, maxResponseBytes: 16_384, allowRedirects: false, timeoutMs: target.timeoutMs ?? 15_000, lookupFn, fetchFn })`; parse response (`JSON.parse` if JSON content-type, else string), throwing `TransportError(502, 'WEBHOOK_UPSTREAM_ERROR', ..., { targetStatus, targetBody })` if `!res.ok`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run tests/upload.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/lib/imgbb.ts src/lib/webhook.ts tests/upload.test.ts
git commit -m "feat: add imgBB uploader and SSRF-hardened custom webhook uploader"
```

---

### Task 3: Image Naming & Optimized `.ico` / `.jxl` Output Encoders

**Files:**
- Modify: `src/types/declarations.d.ts`
- Modify: `src/lib/pipeline.ts`
- Modify: `tests/pipeline.test.ts`

**Interfaces:**
- Produces in `src/lib/pipeline.ts`:
  - `export type OutputFormat = 'auto' | 'jpeg' | 'png' | 'webp' | 'avif' | 'gif' | 'tiff' | 'ico' | 'jxl';`
  - `export type ConcreteFormat = Exclude<OutputFormat, 'auto'>;`
  - `export function sanitizeImageName(rawName: string | undefined, format: ConcreteFormat): { baseName: string; filename: string }`
  - `CompressionOptions` extended with `icoSizes?: number[]`
  - `ProcessRequestOptions` extended with `name?: string`
  - `ProcessResult` extended with `name: string; filename: string;`

- [ ] **Step 1: Write failing tests in `tests/pipeline.test.ts`**

Test:
1. `sanitizeImageName('../../secret/my photo.png', 'webp')` -> `{ baseName: 'my-photo', filename: 'my-photo.webp' }`; empty/invalid `...` -> `{ baseName: 'processed', filename: 'processed.webp' }`.
2. `format: "ico"` on a `600x300` transparent PNG without `icoSizes` auto-fits `<= 256x256` (`256x128`), preserves alpha, sets `mimeType: 'image/x-icon'`, and parses cleanly via `decodeIco()`.
3. `format: "ico"` with `options: { icoSizes: [16, 48, 256] }` packs 3 PNG-compressed frames with alpha intact, verified via `decodeIco()` (`layers.length === 3`, widths `[16, 48, 256]`, `bWidth === 0` encoded properly for `256`).
4. `format: "jxl"` in both `auto` (`quality: 78, effort: 4`) and `manual` (`lossless: true` / `targetSizeKb`) produces valid `.jxl` buffers (`FF 0A` or container) preserving alpha and round-tripping cleanly through `decodeToSharp()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/pipeline.test.ts`
Expected: FAIL (`sanitizeImageName` undefined, `ico`/`jxl` output formats unsupported).

- [ ] **Step 3: Implement `sanitizeImageName`, `.ico` packer, and `.jxl` WASM encoder in `src/lib/pipeline.ts`**

- Add `declare module '@jsquash/jxl/encode.js'` (and `@jsquash/jxl/meta.js` if needed) in `src/types/declarations.d.ts`.
- Add `sanitizeImageName()`, update `MIME_TYPES` (`ico: 'image/x-icon'`, `jxl: 'image/jxl'`) and `ENCODABLE_SET`.
- Implement `getJxlEncoder()` loading `@jsquash/jxl/codec/enc/jxl_enc.wasm` via `readFile` + `WebAssembly.compile`, extracting RGBA from `base.clone().ensureAlpha().raw()`, mapping `quality`, `effort` (`1..9`), `lossless`, `progressive`, returning exact `Buffer.from(new Uint8Array(encodedArrayBuffer))`.
- Implement `packPngsToIco()` + `encodeIco()`: multi-frame when `icoSizes` set (`fit: 'contain'`, transparent padding, `auto` palette-vs-lossless PNG per frame) or single-frame (`fit: 'inside'` `256x256` cap if larger, supporting `targetSizeKb` on single-frame ICO).
- Update `processImageBuffer()` return value to include `name` and `filename`.

- [ ] **Step 4: Run test to verify pass**

Run: `npx vitest run tests/pipeline.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/types/declarations.d.ts src/lib/pipeline.ts tests/pipeline.test.ts
git commit -m "feat: add image name sanitization and optimized .ico and .jxl output encoders"
```

---

### Task 4: Schemas, Hono Routes (`imgbb`, `webhook`, `name`, `ico`, `jxl`) & Compiled ESM Smoke Check

**Files:**
- Modify: `src/schemas.ts`
- Modify: `src/app.ts`
- Modify: `tests/api.test.ts`

**Interfaces:**
- Consumes: `loadEnv`, `uploadToImgbb`, `IMGBB_MAX_BYTES`, `uploadToWebhook`, `processImageBuffer`
- Produces: Updated `ProcessInputSchema`, `DemoProcessSchema`, and `createApp()` supporting `output: 'base64' | 'imgbb' | 'webhook'`, `name`, `format: 'ico' | 'jxl'`, `options.icoSizes`.

- [ ] **Step 1: Write failing tests in `tests/api.test.ts`**

Update/add tests for:
1. `POST /api/v1/process` with `output: 'imgbb'` returns `output.type === 'imgbb'`, `output.filename`, convenience URLs, and full official `output.imgbb` object verbatim; missing `IMGBB_API_KEY` + missing `imgbb.apiKey` returns `503`.
2. `POST /api/v1/process` with `output: 'webhook'` (and custom `headers`, `cookie`, `extraFields`) uploads processed image and returns `output.webhook` status & body; `output: 'webhook'` missing `webhook` object returns `400`; CRLF header injection returns `400`.
3. `POST /api/v1/process` with `format: 'ico'` (`icoSizes: [16, 32]`) and `format: 'jxl'` + `name: '../hero banner.png'` returns sanitized `output.name: 'hero-banner'` & `output.filename`.
4. `POST /api/demo/process` supports `format: 'jxl'`, `format: 'ico'`, `output: 'imgbb'`, and `output: 'webhook'` identically when human puzzle is solved (and still enforces `demoMaxImageBytes` + challenge replay).
5. `tmpfiles.org` URLs in `url` are NOT rewritten to `/dl/`.
6. Compiled `dist/lib/pipeline.js` under `node --input-type=module` encodes `.jxl` and `.ico` without `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/api.test.ts`
Expected: FAIL (`tmpfiles` still expected/active, `imgbb`/`webhook`/`ico`/`jxl`/`name` rejected by Zod).

- [ ] **Step 3: Update `src/schemas.ts` and `src/app.ts`**

- In `src/schemas.ts`:
  - `format`: add `'ico'`, `'jxl'`.
  - `output`: `'base64' | 'imgbb' | 'webhook'`.
  - Add `name?: string` (`1..128`), `imgbb?: { apiKey?, expiration? }`, `webhook?: WebhookSchema`.
  - Add `options.icoSizes?: number[]` (`1..6` ints `1..256`).
  - Cross-field validation: `output === 'webhook'` requires `webhook`; `icoSizes` rejected when `format !== 'ico'` or when `resize` is also set; `imgbb` only when `output === 'imgbb'`; `webhook` only when `output === 'webhook'`.
- In `src/app.ts`:
  - Wire `uploadToImgbb`, `uploadToWebhook`, `config.imgbbApiKey`, `config.imgbbDefaultExpiration`.
  - Both `/api/v1/process` and `/api/demo/process` share `runProcessPipeline`.

- [ ] **Step 4: Run full test suite, typecheck, and compiled `dist/` ESM build**

Run: `npm run typecheck && npm run build && npm test`
Expected: Typecheck exit 0, `dist/` built cleanly, ALL tests in `tests/*.test.ts` PASS (except `tests/web.test.ts` if it still checks `tmpfiles`—update `tests/web.test.ts` in Task 5!). Wait: run `npx vitest run tests/env.test.ts tests/auth.test.ts tests/transport.test.ts tests/upload.test.ts tests/decode.test.ts tests/pipeline.test.ts tests/api.test.ts` to verify all backend suites pass 100%!

- [ ] **Step 5: Commit**

```bash
git add src/schemas.ts src/app.ts tests/api.test.ts
git commit -m "feat: wire imgBB, custom webhook upload, image naming, and .ico/.jxl routes"
```

---

### Task 5: Full Feature Parity UI (`/`), Complete Docs (`/docs`, `README.md`, `DOC.md`) & E2E Check

**Files:**
- Modify: `public/styles.css`
- Modify: `public/index.html`
- Modify: `public/app.js`
- Modify: `public/docs.html`
- Modify: `README.md`
- Modify: `DOC.md`
- Modify: `tests/web.test.ts`

**Interfaces:**
- Consumes: `/api/demo/challenge`, `/api/demo/process` (with `name`, `ico`, `jxl`, `icoSizes`, `imgbb`, `webhook`)
- Produces: Updated human playground (`/`), web reference (`/docs`), root docs (`README.md`, `DOC.md`), and `tests/web.test.ts`.

- [ ] **Step 1: Update failing tests in `tests/web.test.ts`**

Update `tests/web.test.ts` to assert:
- Zero `tmpfiles` references across `public/`, `README.md`, `DOC.md`.
- Zero `API_KEYS` / `IMGBB_API_KEY` secret leaks (`c28a33...` never appears anywhere in `public/` or tracked files!).
- `public/index.html` includes `ico`, `jxl`, `icoSizes`, `imageName`, `outputType` options (`base64`, `imgbb`, `webhook`), `imgbb` optional key/expiration inputs, `webhook` URL/method/payloadFormat/fileFieldName/cookie/headers/extraFields inputs, and zero empty `<img>` tags (`broken-image` compliant) + WCAG AA contrast (`#0369a1`, `--muted: #b0c0d4`).
- `public/docs.html`, `README.md`, and `DOC.md` document `imgBB`, `output: "webhook"` (with headers/cookie), `name`, `.ico`, `.jxl`, and runnable examples.

- [ ] **Step 2: Run `tests/web.test.ts` to verify it fails**

Run: `npx vitest run tests/web.test.ts`
Expected: FAIL because `public/` and root docs still mention `tmpfiles` and lack `imgbb`/`webhook`/`ico`/`jxl`.

- [ ] **Step 3: Update `public/styles.css`, `public/index.html`, `public/app.js`, `public/docs.html`, `README.md`, and `DOC.md`**

- **`public/index.html` + `public/app.js` + `public/styles.css`:**
  - Remove all `tmpfiles` UI text/fields.
  - Add `Image Name` input, `ico` + `jxl` format options + `ICO Sizes` input, and `Output Delivery` selector (`base64`, `imgbb`, `webhook`).
  - Add `imgBB` panel (optional temporary API key + expiration seconds) and `Webhook` panel (URL, method, payload format, file field name, cookie, headers JSON, extra fields JSON).
  - Display `filename`, download with `<name>.<ext>`, copy `base64`/`dataUri`, display `imgBB` links + official JSON (`<pre>`), and display `webhook` status & body snippet.
- **`public/docs.html`, `README.md`, `DOC.md`:**
  - Replace all `tmpfiles.org` docs with `imgBB`, `output: "webhook"` (multipart/binary/json + headers/cookie + SSRF rules), `name`, `.ico` (`icoSizes`, 256px max), and `.jxl` docs + updated cURL, Node `fetch`, and Python `requests` snippets.

- [ ] **Step 4: Run full verification suite & live server smoke check**

Run: `npm run typecheck && npm run build && npm test`
Expected: Typecheck exit 0, `tsc` build exit 0, ALL 7 test files PASS. Also run a quick `dist/server.js` smoke check on `/`, `/docs`, `/health`, `/api/demo/challenge` and confirm `git grep` finds zero `tmpfiles` or hardcoded `c28a33d263d45a4f010d79f0989d3aeb` in tracked files.

- [ ] **Step 5: Commit**

```bash
git add public/ README.md DOC.md tests/web.test.ts
git commit -m "feat: expose imgBB, webhook upload, naming, and .ico/.jxl across UI and docs"
```
