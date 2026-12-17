// Admin session, cookie and login-throttle helpers.
// Uses Web Crypto so the same code runs in Workers and Node's test runtime.

export const SESSION_COOKIE = 'usage_admin_session';
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const encoder = new TextEncoder();

function base64UrlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(text) {
  if (typeof text !== 'string') throw new Error('invalid base64url');
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    'raw', encoder.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  );
}

export async function createSessionToken(username, secret, nowSec = Math.floor(Date.now() / 1000), ttl = SESSION_TTL_SECONDS) {
  const payload = { sub: username, iat: nowSec, exp: nowSec + ttl };
  const payloadPart = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(payloadPart));
  return `${payloadPart}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function verifySessionToken(token, secret, nowSec = Math.floor(Date.now() / 1000), expectedUsername) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  try {
    const key = await importHmacKey(secret);
    const signature = base64UrlDecode(parts[1]);
    const valid = await crypto.subtle.verify('HMAC', key, signature, encoder.encode(parts[0]));
    if (!valid) return null;
    const parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0])));
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.sub !== 'string' || typeof parsed.exp !== 'number') return null;
    if (parsed.exp <= nowSec) return null;
    if (expectedUsername !== undefined && parsed.sub !== expectedUsername) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Constant-time equality for secrets by comparing fixed-length SHA-256 digests. */
export async function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  return equalBytes(new Uint8Array(da), new Uint8Array(db));
}

export function parseCookies(header) {
  const result = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* keep the raw value */ }
    result[name] = value;
  }
  return result;
}

export function getSessionToken(request) {
  return parseCookies(request.headers.get('cookie'))[SESSION_COOKIE] || null;
}

export function buildSessionCookie(token, secure, maxAge = SESSION_TTL_SECONDS) {
  return `${SESSION_COOKIE}=${token}; Path=/admin; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function buildClearSessionCookie(secure) {
  return `${SESSION_COOKIE}=; Path=/admin; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/** Hash the caller IP with SESSION_SECRET so login throttling never stores a raw IP. */
export async function hashClientIp(request, secret) {
  const headerIp = request.headers.get('cf-connecting-ip');
  const forwarded = request.headers.get('x-forwarded-for');
  const ip = (headerIp || (forwarded ? forwarded.split(',')[0].trim() : '') || 'unknown').slice(0, 64);
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(ip));
  return base64UrlEncode(new Uint8Array(signature));
}
