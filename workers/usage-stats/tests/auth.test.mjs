import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createSessionToken,
  hashClientIp,
  parseCookies,
  safeEqualText,
  verifySessionToken,
} from '../src/auth.js';

const SECRET = 'test-secret-please-change';
const NOW = 1790000000;

test('signed session tokens round-trip and reject tampering/expiry/account mismatch', async () => {
  const token = await createSessionToken('admin', SECRET, NOW);
  const parsed = await verifySessionToken(token, SECRET, NOW + 1, 'admin');
  assert.equal(parsed.sub, 'admin');
  assert.equal(parsed.exp, NOW + 7 * 24 * 3600);

  assert.equal(await verifySessionToken(`${token}x`, SECRET, NOW + 1, 'admin'), null);
  assert.equal(await verifySessionToken(token, 'other-secret', NOW + 1, 'admin'), null);
  assert.equal(await verifySessionToken(token, SECRET, NOW + 7 * 24 * 3600 + 1, 'admin'), null);
  assert.equal(await verifySessionToken(token, SECRET, NOW + 1, 'someone-else'), null);
});

test('cookie parsing and attributes are stable', () => {
  assert.deepEqual(parseCookies('a=1; usage_admin_session=abc.def; z=%E4%B8%AD'), {
    a: '1',
    usage_admin_session: 'abc.def',
    z: '中',
  });
  assert.match(buildSessionCookie('token', true), /usage_admin_session=token; Path=\/admin; Max-Age=604800; HttpOnly; SameSite=Lax; Secure/);
  assert.match(buildSessionCookie('token', false), /SameSite=Lax$/);
  assert.match(buildClearSessionCookie(true), /Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax; Secure/);
});

test('secret comparison uses digests and does not short-circuit', async () => {
  assert.equal(await safeEqualText('abc', 'abc'), true);
  assert.equal(await safeEqualText('abc', 'abd'), false);
  assert.equal(await safeEqualText('abc', 123), false);
});

test('client IP hash is stable, secret-dependent and hides the raw address', async () => {
  const request = new Request('https://example.test/admin/api/login', {
    headers: { 'CF-Connecting-IP': '203.0.113.9' },
  });
  const a = await hashClientIp(request, SECRET);
  const b = await hashClientIp(request, SECRET);
  const c = await hashClientIp(request, 'other-secret');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.includes('203.0.113.9'), false);
});
