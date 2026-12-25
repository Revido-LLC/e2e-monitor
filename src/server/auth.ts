import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';

export const SESSION_COOKIE_NAME = 'e2em_session';
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

function deriveKey(adminPassword: string): Buffer {
  return createHash('sha256').update(adminPassword, 'utf8').digest();
}

/**
 * Compares a candidate password against ADMIN_PASSWORD in constant time.
 */
export function verifyPassword(candidate: string, adminPassword: string): boolean {
  const candidateDigest = createHash('sha256').update(candidate, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(adminPassword, 'utf8').digest();
  return timingSafeEqual(candidateDigest, expectedDigest);
}

/**
 * Creates a signed session token `<issuedAtMs>.<HMAC-SHA256(issuedAtMs, key)>`.
 */
export function createSessionToken(adminPassword: string, nowMs = Date.now()): string {
  const issuedAt = String(nowMs);
  const sig = createHmac('sha256', deriveKey(adminPassword)).update(issuedAt).digest('hex');
  return `${issuedAt}.${sig}`;
}

/**
 * Verifies a signed session token against ADMIN_PASSWORD and the 7-day expiry window.
 */
export function verifySessionToken(
  token: string | undefined,
  adminPassword: string,
  nowMs = Date.now(),
): boolean {
  if (!token) {
    return false;
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    return false;
  }

  const [issuedAtStr, sigHex] = parts;
  if (!/^\d+$/.test(issuedAtStr) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return false;
  }

  const issuedAt = Number(issuedAtStr);
  if (!Number.isSafeInteger(issuedAt)) {
    return false;
  }
  if (nowMs - issuedAt > SESSION_MAX_AGE_MS || issuedAt - nowMs > CLOCK_SKEW_TOLERANCE_MS) {
    return false;
  }

  const expectedSig = createHmac('sha256', deriveKey(adminPassword)).update(issuedAtStr).digest();
  const actualSig = Buffer.from(sigHex, 'hex');
  if (actualSig.length !== expectedSig.length) {
    return false;
  }

  return timingSafeEqual(actualSig, expectedSig);
}

/**
 * Detects whether the incoming request arrived over HTTPS (direct or via proxy).
 */
export function isHttpsRequest(c: Context): boolean {
  const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (forwardedProto === 'https') {
    return true;
  }
  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function setSessionCookie(c: Context, adminPassword: string): void {
  setCookie(c, SESSION_COOKIE_NAME, createSessionToken(adminPassword), {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS,
    secure: isHttpsRequest(c),
  });
}

export function clearSessionCookie(c: Context): void {
  setCookie(c, SESSION_COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: 0,
    secure: isHttpsRequest(c),
  });
}

/**
 * Hono middleware enforcing a valid admin session cookie.
 * API routes receive 401 JSON; UI routes redirect to /login.
 */
export function requireAuth(adminPassword: string): MiddlewareHandler {
  return async (c, next) => {
    const token = getCookie(c, SESSION_COOKIE_NAME);
    if (verifySessionToken(token, adminPassword)) {
      await next();
      return;
    }

    if (c.req.path.startsWith('/api/')) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    return c.redirect('/login', 302);
  };
}
