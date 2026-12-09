import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

export interface AppConfig {
  nodeEnv: string;
  port: number;
  apiKeys: string[];
  corsOrigins: string[];
  challengeSecret: string;
  maxImageBytes: number;
  demoMaxImageBytes: number;
  maxInputPixels: number;
  imgbbApiKey?: string;
  imgbbDefaultExpiration?: number;
}

function parseCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parsePositiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function loadEnv(source: Record<string, string | undefined> = process.env): AppConfig {
  const nodeEnv = source.NODE_ENV?.trim() || 'development';
  const apiKeys = parseCsv(source.API_KEYS);
  const corsOrigins = parseCsv(source.CORS_ORIGINS);

  for (const origin of corsOrigins) {
    if (origin.includes('*')) {
      throw new Error('Wildcard * is not allowed in CORS_ORIGINS');
    }
  }

  let challengeSecret = source.CHALLENGE_SECRET?.trim() || '';
  if (nodeEnv === 'production') {
    if (apiKeys.length === 0) {
      throw new Error('API_KEYS must be set in production');
    }
    if (challengeSecret.length < 16) {
      throw new Error('CHALLENGE_SECRET must be at least 16 characters in production');
    }
  } else if (!challengeSecret) {
    challengeSecret = randomBytes(32).toString('hex');
  }

  const imgbbApiKey = source.IMGBB_API_KEY?.trim() || undefined;
  let imgbbDefaultExpiration: number | undefined;
  const rawDefaultExp = source.IMGBB_DEFAULT_EXPIRATION?.trim().toLowerCase();
  if (rawDefaultExp !== undefined && rawDefaultExp !== '' && rawDefaultExp !== '0' && rawDefaultExp !== 'never') {
    const rawExp = parsePositiveInt(rawDefaultExp, 3600, 'IMGBB_DEFAULT_EXPIRATION');
    imgbbDefaultExpiration = Math.min(15_552_000, Math.max(60, rawExp));
  }

  return {
    nodeEnv,
    port: parsePositiveInt(source.PORT, 3000, 'PORT'),
    apiKeys,
    corsOrigins,
    challengeSecret,
    maxImageBytes: parsePositiveInt(source.MAX_IMAGE_BYTES, 26_214_400, 'MAX_IMAGE_BYTES'),
    demoMaxImageBytes: parsePositiveInt(source.DEMO_MAX_IMAGE_BYTES, 10_485_760, 'DEMO_MAX_IMAGE_BYTES'),
    maxInputPixels: parsePositiveInt(source.MAX_INPUT_PIXELS, 64_000_000, 'MAX_INPUT_PIXELS'),
    ...(imgbbApiKey ? { imgbbApiKey } : {}),
    ...(imgbbDefaultExpiration !== undefined ? { imgbbDefaultExpiration } : {}),
  };
}

export function loadDotEnvIfPresent(paths: Array<string | URL>): string | null {
  // shortcut: process.loadEnvFile requires Node >= 20.12; ignores missing files cleanly via existsSync
  if (typeof process.loadEnvFile !== 'function') return null;
  for (const candidate of paths) {
    if (existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return typeof candidate === 'string' ? candidate : candidate.pathname;
    }
  }
  return null;
}
