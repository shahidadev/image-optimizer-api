import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';

export function extractBearerOrHeaderKey(headers: {
  get(name: string): string | null | undefined;
}): string | null {
  const headerKey = headers.get('x-api-key')?.trim();
  if (headerKey) return headerKey;

  const auth = headers.get('authorization')?.trim();
  if (!auth) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyApiKey(providedKey: string | null, validKeys: string[]): boolean {
  if (!providedKey || validKeys.length === 0) return false;
  const providedDigest = sha256Buffer(providedKey);
  let matched = false;
  for (const key of validKeys) {
    if (!key) continue;
    const expectedDigest = sha256Buffer(key);
    if (timingSafeEqual(providedDigest, expectedDigest)) {
      matched = true;
    }
  }
  return matched;
}

export function resolveAllowedCorsOrigin(
  origin: string | null | undefined,
  allowlist: string[],
): string | null {
  if (!origin || allowlist.length === 0) return null;
  return allowlist.includes(origin) ? origin : null;
}

export interface HumanChallengeResponse {
  token: string;
  expiresAt: number;
  svgDataUri: string;
}

export interface ChallengeVerificationResult {
  ok: boolean;
  reason?:
    | 'expired'
    | 'invalid_signature'
    | 'wrong_answer'
    | 'honeypot'
    | 'replayed'
    | 'rate_limited';
}

interface SignedPayload {
  id: string;
  answerHash: string;
  exp: number;
}

export class HumanChallengeService {
  private readonly secret: string;
  private readonly ttlMs: number;
  private readonly maxRequestsPerMinute: number;
  private readonly usedChallengeIds = new Map<string, number>();
  private readonly ipWindows = new Map<string, number[]>();

  constructor(secret: string, opts?: { ttlMs?: number; maxRequestsPerMinute?: number }) {
    if (!secret) throw new Error('Challenge secret must not be empty');
    this.secret = secret;
    this.ttlMs = opts?.ttlMs ?? 90_000;
    this.maxRequestsPerMinute = opts?.maxRequestsPerMinute ?? 10;
  }

  private sign(encodedPayload: string): string {
    return createHmac('sha256', this.secret).update(encodedPayload).digest('base64url');
  }

  private prune(nowMs: number): void {
    for (const [id, exp] of this.usedChallengeIds) {
      if (exp <= nowMs) this.usedChallengeIds.delete(id);
    }
    const cutoff = nowMs - 60_000;
    for (const [ip, timestamps] of this.ipWindows) {
      const recent = timestamps.filter((ts) => ts > cutoff);
      if (recent.length === 0) {
        this.ipWindows.delete(ip);
      } else {
        this.ipWindows.set(ip, recent);
      }
    }
  }

  private renderPuzzleSvg(a: number, op: '+' | '-', b: number): string {
    const noiseLines = Array.from({ length: 5 }, (_, idx) => {
      const x1 = randomInt(0, 40);
      const y1 = randomInt(5, 52);
      const cx = randomInt(50, 130);
      const cy = randomInt(2, 54);
      const x2 = randomInt(140, 180);
      const y2 = randomInt(5, 52);
      const shade = 75 + idx * 20;
      return `<path d="M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}" stroke="rgb(${shade},${shade + 15},130)" stroke-width="1.3" fill="none" opacity="0.55"/>`;
    }).join('');

    const dots = Array.from({ length: 14 }, () => {
      const cx = randomInt(6, 174);
      const cy = randomInt(6, 50);
      return `<circle cx="${cx}" cy="${cy}" r="1.2" fill="#64748b" opacity="0.45"/>`;
    }).join('');

    const parts = [
      { text: String(a), x: 18 + randomInt(-2, 3), y: 36 + randomInt(-3, 3), rot: randomInt(-9, 9) },
      { text: op, x: 64 + randomInt(-2, 3), y: 36 + randomInt(-3, 3), rot: randomInt(-12, 12) },
      { text: String(b), x: 92 + randomInt(-2, 3), y: 36 + randomInt(-3, 3), rot: randomInt(-9, 9) },
      { text: '= ?', x: 132 + randomInt(-2, 3), y: 36 + randomInt(-2, 2), rot: randomInt(-5, 5) },
    ];

    const texts = parts
      .map(
        (p) =>
          `<text x="${p.x}" y="${p.y}" transform="rotate(${p.rot} ${p.x} ${p.y})" font-family="monospace" font-size="22" font-weight="700" fill="#f8fafc">${p.text}</text>`,
      )
      .join('');

    return `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="56" viewBox="0 0 180 56"><rect width="180" height="56" rx="8" fill="#0f172a"/>${dots}${texts}${noiseLines}</svg>`;
  }

  createChallenge(): HumanChallengeResponse {
    const a = randomInt(11, 50);
    const b = randomInt(2, a);
    const op: '+' | '-' = randomInt(0, 2) === 0 ? '+' : '-';
    const answer = op === '+' ? String(a + b) : String(a - b);
    const id = randomUUID();
    const expiresAt = Date.now() + this.ttlMs;

    const payload: SignedPayload = {
      id,
      answerHash: createHash('sha256').update(`${id}:${answer}`).digest('hex'),
      exp: expiresAt,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const token = `${encoded}.${this.sign(encoded)}`;
    const svg = this.renderPuzzleSvg(a, op, b);

    return {
      token,
      expiresAt,
      svgDataUri: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
    };
  }

  verifySubmission(input: {
    token: string;
    answer: string;
    honeypot?: string;
    clientIp: string;
    nowMs?: number;
  }): ChallengeVerificationResult {
    const nowMs = input.nowMs ?? Date.now();
    if (input.honeypot && input.honeypot.trim().length > 0) {
      return { ok: false, reason: 'honeypot' };
    }

    const parts = input.token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, reason: 'invalid_signature' };
    }

    const [encoded, signature] = parts;
    const expectedSig = this.sign(encoded);
    const sigBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      return { ok: false, reason: 'invalid_signature' };
    }

    let payload: SignedPayload;
    try {
      payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedPayload;
    } catch {
      return { ok: false, reason: 'invalid_signature' };
    }

    if (!payload.id || !payload.answerHash || typeof payload.exp !== 'number') {
      return { ok: false, reason: 'invalid_signature' };
    }

    if (nowMs > payload.exp) {
      return { ok: false, reason: 'expired' };
    }

    this.prune(nowMs);

    if (this.usedChallengeIds.has(payload.id)) {
      return { ok: false, reason: 'replayed' };
    }

    const recentHits = this.ipWindows.get(input.clientIp) ?? [];
    if (recentHits.length >= this.maxRequestsPerMinute) {
      return { ok: false, reason: 'rate_limited' };
    }

    const normalizedAnswer = input.answer.trim();
    const submittedHash = createHash('sha256')
      .update(`${payload.id}:${normalizedAnswer}`)
      .digest();
    const expectedHash = Buffer.from(payload.answerHash, 'hex');

    recentHits.push(nowMs);
    this.ipWindows.set(input.clientIp, recentHits);

    if (submittedHash.length !== expectedHash.length || !timingSafeEqual(submittedHash, expectedHash)) {
      return { ok: false, reason: 'wrong_answer' };
    }

    this.usedChallengeIds.set(payload.id, payload.exp);
    return { ok: true };
  }
}
