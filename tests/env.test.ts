import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDotEnvIfPresent, loadEnv } from '../src/lib/env.js';

describe('loadEnv', () => {
  it('returns default limits and parses comma-separated keys, origins, and imgbb config', () => {
    const cfg = loadEnv({
      NODE_ENV: 'test',
      API_KEYS: ' key-1 , key-2 ',
      CORS_ORIGINS: 'https://a.example.com, https://b.example.com',
      IMGBB_API_KEY: ' imgbb-key-123 ',
    });
    expect(cfg.apiKeys).toEqual(['key-1', 'key-2']);
    expect(cfg.corsOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(cfg.maxImageBytes).toBe(26214400);
    expect(cfg.demoMaxImageBytes).toBe(10485760);
    expect(cfg.maxInputPixels).toBe(64000000);
    expect(cfg.imgbbApiKey).toBe('imgbb-key-123');
    expect(cfg.imgbbDefaultExpiration).toBeUndefined();
    expect('tmpfilesDefaultExpire' in cfg).toBe(false);
    expect(cfg.challengeSecret.length).toBeGreaterThanOrEqual(32);
  });

  it('throws in production when API_KEYS or CHALLENGE_SECRET is missing', () => {
    expect(() => loadEnv({ NODE_ENV: 'production', CHALLENGE_SECRET: 's'.repeat(32) })).toThrow(/API_KEYS/);
    expect(() => loadEnv({ NODE_ENV: 'production', API_KEYS: 'k1' })).toThrow(/CHALLENGE_SECRET/);
  });

  it('rejects wildcard * in CORS_ORIGINS and clamps IMGBB_DEFAULT_EXPIRATION', () => {
    expect(() => loadEnv({ NODE_ENV: 'test', CORS_ORIGINS: '*' })).toThrow(/wildcard|\*/i);
    const low = loadEnv({ NODE_ENV: 'test', IMGBB_DEFAULT_EXPIRATION: '10' });
    expect(low.imgbbDefaultExpiration).toBe(60);
    const high = loadEnv({ NODE_ENV: 'test', IMGBB_DEFAULT_EXPIRATION: '99999999' });
    expect(high.imgbbDefaultExpiration).toBe(15552000);
    const neverNum = loadEnv({ NODE_ENV: 'test', IMGBB_DEFAULT_EXPIRATION: '0' });
    expect(neverNum.imgbbDefaultExpiration).toBeUndefined();
    const neverWord = loadEnv({ NODE_ENV: 'test', IMGBB_DEFAULT_EXPIRATION: 'never' });
    expect(neverWord.imgbbDefaultExpiration).toBeUndefined();
  });

  it('loads missing env keys from .env via loadDotEnvIfPresent without overwriting existing env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'imgopt-env-'));
    const envFile = join(dir, '.env');
    writeFileSync(envFile, 'TEST_DOTENV_A=from-file\nTEST_DOTENV_B=from-file-b\n', 'utf8');

    const prevA = process.env.TEST_DOTENV_A;
    const prevB = process.env.TEST_DOTENV_B;
    process.env.TEST_DOTENV_A = 'already-set';
    delete process.env.TEST_DOTENV_B;

    try {
      const loaded = loadDotEnvIfPresent([join(dir, 'missing.env'), envFile]);
      expect(loaded).toBe(envFile);
      expect(process.env.TEST_DOTENV_A).toBe('already-set');
      expect(process.env.TEST_DOTENV_B).toBe('from-file-b');
      expect(loadDotEnvIfPresent([join(dir, 'nope.env')])).toBeNull();
    } finally {
      if (prevA === undefined) delete process.env.TEST_DOTENV_A;
      else process.env.TEST_DOTENV_A = prevA;
      if (prevB === undefined) delete process.env.TEST_DOTENV_B;
      else process.env.TEST_DOTENV_B = prevB;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
