import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const rootDir = process.cwd();
const publicDir = join(rootDir, 'public');

function readText(relPath: string): string {
  return readFileSync(join(rootDir, relPath), 'utf8');
}

describe('public static pages, root docs & zero secret leakage', () => {
  it('never leaks API keys, imgBB keys, or calls /api/v1/process from homepage app.js', () => {
    const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');
    const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');
    const docsHtml = readFileSync(join(publicDir, 'docs.html'), 'utf8');
    const stylesCss = readFileSync(join(publicDir, 'styles.css'), 'utf8');
    const readmeMd = readText('README.md');
    const docMd = readText('DOC.md');

    expect(stylesCss.length).toBeGreaterThan(100);
    expect(appJs).toContain('/api/demo/challenge');
    expect(appJs).toContain('/api/demo/process');
    expect(appJs).toContain('data.svgDataUri');
    expect(appJs).not.toContain('data.svg)');
    expect(appJs).not.toContain('/api/v1/process');
    expect(appJs).not.toMatch(/x-api-key|API_KEYS|CHALLENGE_SECRET|IMGBB_API_KEY/i);
    expect(indexHtml).not.toMatch(/API_KEYS|CHALLENGE_SECRET|IMGBB_API_KEY|dev-secret-key/i);
    expect(docsHtml).not.toMatch(/dev-secret-key|CHALLENGE_SECRET/i);

    const envPath = join(rootDir, '.env');
    if (existsSync(envPath)) {
      const envContent = readFileSync(envPath, 'utf8');
      const match = envContent.match(/^IMGBB_API_KEY=(.+)$/m);
      const liveKey = match?.[1]?.trim();
      if (liveKey && liveKey.length >= 12) {
        for (const content of [indexHtml, appJs, docsHtml, stylesCss, readmeMd, docMd]) {
          expect(content).not.toContain(liveKey);
        }
      }
    }

    for (const content of [indexHtml, appJs, docsHtml, stylesCss, readmeMd, docMd]) {
      expect(content).not.toMatch(/tmpfiles/i);
      expect(content).not.toMatch(/expireSeconds/i);
    }
  });

  it('includes all required interactive controls, accessibility tokens, and zero empty <img> tags', () => {
    const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');
    const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');
    const stylesCss = readFileSync(join(publicDir, 'styles.css'), 'utf8');

    for (const fmt of ['auto', 'jpeg', 'png', 'webp', 'avif', 'gif', 'tiff', 'ico', 'jxl']) {
      expect(indexHtml).toContain(`value="${fmt}"`);
    }
    expect(indexHtml).toContain('scalePercent');
    expect(indexHtml).toContain('targetSizeKb');
    expect(indexHtml).toContain('icoSizes');
    expect(indexHtml).toContain('imageName');
    expect(indexHtml).toContain('value="imgbb"');
    expect(indexHtml).toContain('imgbbNeverExpire');
    expect(indexHtml).toContain('value="webhook"');
    expect(indexHtml).toContain('webhookUrl');
    expect(indexHtml).toContain('webhookHeaders');
    expect(indexHtml).toContain('webhookCookie');
    expect(indexHtml).toContain('honeypot');
    expect(indexHtml).toContain('challengeAnswer');
    expect(indexHtml).toContain('/docs');

    const imgTags = indexHtml.match(/<img\b[^>]*>/gi) ?? [];
    expect(imgTags.length).toBeGreaterThan(0);
    for (const tag of imgTags) {
      expect(tag).toMatch(/\bsrc=["'][^"']+["']/i);
    }

    expect(stylesCss).toContain('--accent-strong: #0369a1');
    expect(stylesCss).toContain('--muted: #b0c0d4');

    expect(appJs).toContain('icoSizes');
    expect(appJs).toContain('imageName');
    expect(appJs).toContain('imgbb');
    expect(appJs).toContain('imgbbServerConfigured');
    expect(appJs).toContain('webhook');
    expect(appJs).toContain('payloadFormat');

    const manualMarker = '<div id="manualSection"';
    const manualIdx = indexHtml.indexOf(manualMarker);
    expect(manualIdx).toBeGreaterThan(0);
    const beforeManualHtml = indexHtml.slice(0, manualIdx);
    const afterManualHtml = indexHtml.slice(manualIdx);
    expect(beforeManualHtml).toContain('id="scalePercent"');
    expect(beforeManualHtml).toContain('id="width"');
    expect(beforeManualHtml).toContain('id="height"');
    expect(beforeManualHtml).toContain('id="targetSizeKb"');
    expect(beforeManualHtml).toContain('id="quality"');
    expect(beforeManualHtml).toContain('id="qualityRange"');
    expect(afterManualHtml).not.toContain('id="quality"');

    const manualBlockStart = appJs.indexOf("if (payload.mode === 'manual')");
    expect(manualBlockStart).toBeGreaterThan(0);
    const beforeManualJs = appJs.slice(0, manualBlockStart);
    expect(beforeManualJs).toContain("numOrUndefined('scalePercent')");
    expect(beforeManualJs).toContain("$('targetSizeKb')");
    expect(beforeManualJs).toContain("numOrUndefined('quality')");
    expect(appJs).toContain('applied.params');
  });

  it('documents authentication, CORS, limits, parameters, imgBB, webhook, .ico, .jxl, and snippets across docs', () => {
    const docsHtml = readFileSync(join(publicDir, 'docs.html'), 'utf8');
    const readmeMd = readText('README.md');
    const docMd = readText('DOC.md');

    for (const doc of [docsHtml, readmeMd, docMd]) {
      expect(doc).toContain('/api/v1/process');
      expect(doc).toContain('imgbb');
      expect(doc).toContain('webhook');
      expect(doc).toContain('payloadFormat');
      expect(doc).toContain('headers');
      expect(doc).toContain('cookie');
      expect(doc).toContain('ico');
      expect(doc).toContain('icoSizes');
      expect(doc).toContain('jxl');
      expect(doc).toContain('name');
      expect(doc).toContain('IMGBB_API_KEY');
      expect(doc).toContain('scalePercent');
      expect(doc).toContain('quality');
      expect(doc).toContain('targetSizeKb');
      expect(doc).toContain('curl');
    }
    expect(docsHtml).toContain('ceiling');
    expect(docMd).toContain('ceiling');

    expect(docsHtml).toContain('x-api-key');
    expect(docsHtml).toContain('Authorization: Bearer');
    expect(docsHtml).toContain('Access-Control-Allow-Origin: *');
    expect(docsHtml).not.toContain('CORS_ORIGINS');
    expect(readmeMd).not.toContain('CORS_ORIGINS');
    expect(docMd).not.toContain('CORS_ORIGINS');
    expect(readText('.env.example')).not.toContain('CORS_ORIGINS');
    if (existsSync(join(rootDir, '.env'))) {
      expect(readText('.env')).not.toContain('CORS_ORIGINS');
    }
    expect(docsHtml).toContain('4.5 MB');
    expect(docsHtml).toContain('504');
    expect(docsHtml).toContain('fetch(');
    expect(docsHtml).toContain('requests.post');

    expect(docsHtml).not.toContain('64 base chars');
    expect(docsHtml).toContain('80');
    expect(docMd).toContain('svgDataUri');
    expect(docMd).toContain('src/index.ts');
    expect(docMd).not.toContain('api/index.ts');
    expect(docMd).not.toContain('src/lib/challenge.ts');
    expect(docMd).toContain('encode:webp');

    const pkgJson = JSON.parse(readText('package.json')) as {
      name: string;
      devDependencies: Record<string, string>;
    };
    expect(pkgJson.name).toBe('image-optimizer-api');
    expect(pkgJson.devDependencies.typescript).toMatch(/^\^?5\./);

    const tsconfig = JSON.parse(readText('tsconfig.json')) as {
      compilerOptions: { typeRoots?: string[] };
    };
    expect(tsconfig.compilerOptions.typeRoots).toContain('./node_modules/@types');

    const vercelConfig = JSON.parse(readText('vercel.json')) as {
      rewrites?: unknown;
      functions?: Record<string, { includeFiles?: string }>;
    };
    expect(vercelConfig.rewrites).toBeUndefined();
    expect(vercelConfig.functions?.['src/index.ts']).toBeDefined();
    expect(vercelConfig.functions?.['src/index.ts']?.includeFiles).toContain('public/**');

    expect(existsSync(join(rootDir, 'src/index.ts'))).toBe(true);
    expect(existsSync(join(rootDir, 'src/app.ts'))).toBe(false);
    expect(existsSync(join(rootDir, 'src/server.ts'))).toBe(false);

    const entrySrc = readText('src/index.ts');
    expect(entrySrc).toMatch(/from\s+['"]hono['"]/);
    expect(entrySrc).toContain('new Hono');
    expect(entrySrc).toContain('export default');

    expect(readmeMd).toContain('https://github.com/shahidadev/image-optimizer-api');
    expect(readmeMd).toContain('vercel.com/new/');
    expect(readmeMd).toContain('Postman');
    expect(readmeMd).toContain('apiKey');
    expect(readmeMd).toContain('form-data');
    expect(docsHtml).toContain('Postman');
    expect(docMd).toContain('Postman');

    for (const content of [docsHtml, readmeMd, docMd, readText('public/index.html'), readText('public/app.js')]) {
      expect(content).not.toMatch(/image-studio-api|Image Studio/i);
    }
  });
});
