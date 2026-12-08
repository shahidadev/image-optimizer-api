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
