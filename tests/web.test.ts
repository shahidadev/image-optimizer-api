import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const publicDir = join(process.cwd(), 'public');

describe('public static pages & zero secret leakage', () => {
  it('never leaks API keys or calls /api/v1/process from homepage app.js', () => {
    const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');
    const appJs = readFileSync(join(publicDir, 'app.js'), 'utf8');
    const docsHtml = readFileSync(join(publicDir, 'docs.html'), 'utf8');
    const stylesCss = readFileSync(join(publicDir, 'styles.css'), 'utf8');

    expect(stylesCss.length).toBeGreaterThan(100);
    expect(appJs).toContain('/api/demo/challenge');
    expect(appJs).toContain('/api/demo/process');
    expect(appJs).not.toContain('/api/v1/process');
    expect(appJs).not.toMatch(/x-api-key|API_KEYS|CHALLENGE_SECRET/i);
    expect(indexHtml).not.toMatch(/API_KEYS|CHALLENGE_SECRET|dev-secret-key/i);
    expect(docsHtml).not.toMatch(/dev-secret-key|CHALLENGE_SECRET/i);
  });

  it('includes all required interactive controls and human gate fields on index.html', () => {
    const indexHtml = readFileSync(join(publicDir, 'index.html'), 'utf8');

    for (const fmt of ['auto', 'jpeg', 'png', 'webp', 'avif', 'gif', 'tiff']) {
      expect(indexHtml).toContain(`value="${fmt}"`);
    }
    expect(indexHtml).toContain('scalePercent');
    expect(indexHtml).toContain('targetSizeKb');
    expect(indexHtml).toContain('tmpfiles');
    expect(indexHtml).toContain('honeypot');
    expect(indexHtml).toContain('challengeAnswer');
    expect(indexHtml).toContain('/docs');
  });

  it('documents authentication, CORS, limits, parameters, and code snippets on docs.html', () => {
    const docsHtml = readFileSync(join(publicDir, 'docs.html'), 'utf8');

    expect(docsHtml).toContain('/api/v1/process');
    expect(docsHtml).toContain('x-api-key');
    expect(docsHtml).toContain('Authorization: Bearer');
    expect(docsHtml).toContain('CORS_ORIGINS');
    expect(docsHtml).toContain('4.5 MB');
    expect(docsHtml).toContain('tmpfiles.org');
    expect(docsHtml).toContain('scalePercent');
    expect(docsHtml).toContain('targetSizeKb');
    expect(docsHtml).toContain('curl');
    expect(docsHtml).toContain('fetch(');
    expect(docsHtml).toContain('requests.post');
  });
});
