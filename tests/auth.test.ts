import { describe, expect, it } from 'vitest';
import {
  extractBearerOrHeaderKey,
  HumanChallengeService,
  resolveAllowedCorsOrigin,
  verifyApiKey,
} from '../src/lib/auth.js';

function solveSvgPuzzle(svgDataUri: string): string {
  const svg = Buffer.from(svgDataUri.replace('data:image/svg+xml;base64,', ''), 'base64').toString('utf8');
  const text = svg.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const match = text.match(/(\d+)\s*([+-])\s*(\d+)/);
  if (!match) throw new Error(`Could not extract puzzle from SVG: ${text}`);
  return String(match[2] === '+' ? Number(match[1]) + Number(match[3]) : Number(match[1]) - Number(match[3]));
}

describe('API key & CORS auth', () => {
  it('validates matching x-api-key or Authorization Bearer using constant-time hashing', () => {
    expect(verifyApiKey('secret-1', ['secret-1', 'secret-2'])).toBe(true);
    expect(verifyApiKey('wrong', ['secret-1'])).toBe(false);
    expect(verifyApiKey(null, ['secret-1'])).toBe(false);
    expect(extractBearerOrHeaderKey(new Headers({ Authorization: 'Bearer abc123' }))).toBe('abc123');
    expect(extractBearerOrHeaderKey(new Headers({ Authorization: 'bearer abc123' }))).toBe('abc123');
    expect(extractBearerOrHeaderKey(new Headers({ 'x-api-key': 'xyz' }))).toBe('xyz');
  });

  it('allows only exact origins from CORS_ORIGINS', () => {
    expect(resolveAllowedCorsOrigin('https://app.internal', ['https://app.internal'])).toBe('https://app.internal');
    expect(resolveAllowedCorsOrigin('https://evil.com', ['https://app.internal'])).toBeNull();
    expect(resolveAllowedCorsOrigin('https://app.internal', [])).toBeNull();
    expect(resolveAllowedCorsOrigin(undefined, ['https://app.internal'])).toBeNull();
  });
});

describe('HumanChallengeService', () => {
  it('creates an inline SVG challenge, verifies valid answer once, and blocks replay, tampering, expiry, honeypot, and bursts', () => {
    const svc = new HumanChallengeService('test-secret-32-chars-minimum-1234', {
      ttlMs: 90_000,
      maxRequestsPerMinute: 2,
    });
    const ch = svc.createChallenge();
    expect(ch.svgDataUri.startsWith('data:image/svg+xml;base64,')).toBe(true);

    const ans = solveSvgPuzzle(ch.svgDataUri);
    expect(svc.verifySubmission({ token: ch.token, answer: ans, honeypot: '', clientIp: '1.2.3.4' })).toEqual({
      ok: true,
    });
    expect(svc.verifySubmission({ token: ch.token, answer: ans, honeypot: '', clientIp: '1.2.3.4' })).toEqual({
      ok: false,
      reason: 'replayed',
    });

    const ch2 = svc.createChallenge();
    expect(
      svc.verifySubmission({ token: `${ch2.token}x`, answer: '0', honeypot: '', clientIp: '1.2.3.4' }).reason,
    ).toBe('invalid_signature');
    expect(
      svc.verifySubmission({ token: ch2.token, answer: '99999', honeypot: '', clientIp: '1.2.3.4' }).reason,
    ).toBe('wrong_answer');
    expect(
      svc.verifySubmission({ token: ch2.token, answer: '0', honeypot: 'bot-filled', clientIp: '1.2.3.4' }).reason,
    ).toBe('honeypot');
    expect(
      svc.verifySubmission({
        token: ch2.token,
        answer: '0',
        honeypot: '',
        clientIp: '1.2.3.4',
        nowMs: ch2.expiresAt + 1,
      }).reason,
    ).toBe('expired');

    const ch3 = svc.createChallenge();
    expect(
      svc.verifySubmission({
        token: ch3.token,
        answer: solveSvgPuzzle(ch3.svgDataUri),
        honeypot: '',
        clientIp: '9.9.9.9',
      }).ok,
    ).toBe(true);

    const ch4 = svc.createChallenge();
    expect(
      svc.verifySubmission({
        token: ch4.token,
        answer: solveSvgPuzzle(ch4.svgDataUri),
        honeypot: '',
        clientIp: '9.9.9.9',
      }).ok,
    ).toBe(true);

    const ch5 = svc.createChallenge();
    expect(
      svc.verifySubmission({
        token: ch5.token,
        answer: solveSvgPuzzle(ch5.svgDataUri),
        honeypot: '',
        clientIp: '9.9.9.9',
      }).reason,
    ).toBe('rate_limited');
  });
});
