// Cloudflare Worker: anonymous usage ingest for bible / cx / books / sg + admin analytics.
// Bindings: DB (D1). Secrets: ADMIN_USERNAME, ADMIN_PASSWORD, SESSION_SECRET.
// Var: REPORT_TZ_OFFSET (whole hours, default 8).

import {
  APPS,
  MAX_BODY_BYTES,
  dayKey,
  parseOffset,
  sanitizeText,
  validateReport,
} from './validation.js';
import { inspectNetwork } from './network.js';
import { resolveGeo } from './geo.js';
import {
  buildClearSessionCookie,
  buildSessionCookie,
  createSessionToken,
  getSessionToken,
  hashClientIp,
  safeEqualText,
  verifySessionToken,
} from './auth.js';
import {
  buildCsv,
  getBreakdown,
  getOverview,
  getRetentionPayload,
} from './stats.js';

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const REPORT_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
};

const ADMIN_CACHEABLE_PATHS = new Set([
  '/admin/api/overview',
  '/admin/api/breakdown',
  '/admin/api/retention',
]);
const ADMIN_CACHE_TTL_SECONDS = 300;

function adminCache() {
  if (typeof caches === 'undefined' || !caches || !caches.default) return null;
  return caches.default;
}

function adminCacheKey(url) {
  const key = new URL(url.toString());
  key.searchParams.delete('refresh');
  return new Request(key.toString(), { method: 'GET' });
}

async function readAdminCache(url) {
  const cache = adminCache();
  if (!cache) return null;
  try {
    return await cache.match(adminCacheKey(url));
  } catch {
    return null;
  }
}

async function storeAdminCache(url, response) {
  const cache = adminCache();
  if (!cache) return response;
  try {
    const body = await response.clone().arrayBuffer();
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', `public, max-age=${ADMIN_CACHE_TTL_SECONDS}`);
    await cache.put(adminCacheKey(url), new Response(body, { status: response.status, headers }));
    const outHeaders = new Headers(response.headers);
    outHeaders.set('X-Usage-Cache', 'MISS');
    return new Response(body, { status: response.status, headers: outHeaders });
  } catch (error) {
    console.warn('[usage-stats] admin cache store failed', error);
    return response;
  }
}

async function cachedAdminResponse(hit) {
  if (!hit) return null;
  const headers = new Headers(hit.headers);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Usage-Cache', 'HIT');
  return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers });
}

const INSTALL_UPSERT = `
INSERT INTO installations (
  app, install_id, id_source, first_seen, last_seen, first_day, last_day,
  first_version, last_version, platform, os_name, os_version, device_manufacturer,
  device_model, webview_version, screen_width, screen_height, dpr, locale,
  language, timezone, network, is_native, is_pwa, country, region, city, colo, asn,
  ip, original_ip, is_proxy,
  geo_country, geo_region, geo_city, geo_isp, geo_source, geo_ip, geo_updated_at,
  client_ipv4
) VALUES (
  ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
  ?, ?, ?, ?, ?, ?, ?, ?
)
ON CONFLICT(app, install_id) DO UPDATE SET
  id_source = excluded.id_source,
  last_seen = excluded.last_seen,
  last_day = excluded.last_day,
  last_version = COALESCE(NULLIF(excluded.last_version, ''), installations.last_version),
  platform = excluded.platform,
  os_name = COALESCE(NULLIF(excluded.os_name, ''), installations.os_name),
  os_version = COALESCE(NULLIF(excluded.os_version, ''), installations.os_version),
  device_manufacturer = COALESCE(NULLIF(excluded.device_manufacturer, ''), installations.device_manufacturer),
  device_model = COALESCE(NULLIF(excluded.device_model, ''), installations.device_model),
  webview_version = COALESCE(NULLIF(excluded.webview_version, ''), installations.webview_version),
  screen_width = COALESCE(excluded.screen_width, installations.screen_width),
  screen_height = COALESCE(excluded.screen_height, installations.screen_height),
  dpr = COALESCE(excluded.dpr, installations.dpr),
  locale = COALESCE(NULLIF(excluded.locale, ''), installations.locale),
  language = COALESCE(NULLIF(excluded.language, ''), installations.language),
  timezone = COALESCE(NULLIF(excluded.timezone, ''), installations.timezone),
  network = COALESCE(NULLIF(excluded.network, ''), installations.network),
  is_native = excluded.is_native,
  is_pwa = excluded.is_pwa,
  country = COALESCE(NULLIF(excluded.country, ''), installations.country),
  region = COALESCE(NULLIF(excluded.region, ''), installations.region),
  city = COALESCE(NULLIF(excluded.city, ''), installations.city),
  colo = COALESCE(NULLIF(excluded.colo, ''), installations.colo),
  asn = COALESCE(excluded.asn, installations.asn),
  ip = excluded.ip,
  original_ip = excluded.original_ip,
  is_proxy = excluded.is_proxy,
  geo_country = COALESCE(NULLIF(excluded.geo_country, ''), installations.geo_country),
  geo_region = COALESCE(NULLIF(excluded.geo_region, ''), installations.geo_region),
  geo_city = COALESCE(NULLIF(excluded.geo_city, ''), installations.geo_city),
  geo_isp = COALESCE(NULLIF(excluded.geo_isp, ''), installations.geo_isp),
  geo_source = COALESCE(NULLIF(excluded.geo_source, ''), installations.geo_source),
  geo_ip = COALESCE(NULLIF(excluded.geo_ip, ''), installations.geo_ip),
  geo_updated_at = COALESCE(excluded.geo_updated_at, installations.geo_updated_at),
  client_ipv4 = COALESCE(NULLIF(excluded.client_ipv4, ''), installations.client_ipv4)
`;

const DAY_MARK_UPSERT = `
INSERT INTO daily_usage (
  app, day, install_id, version, platform, first_report_at, last_report_at, active_ms, session_count
) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)
ON CONFLICT(app, day, install_id) DO UPDATE SET
  last_report_at = excluded.last_report_at,
  version = COALESCE(NULLIF(excluded.version, ''), daily_usage.version),
  platform = COALESCE(NULLIF(excluded.platform, ''), daily_usage.platform)
`;

const USAGE_UPSERT = `
INSERT INTO daily_usage (
  app, day, install_id, version, platform, first_report_at, last_report_at, active_ms, session_count, sessions_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(app, day, install_id) DO UPDATE SET
  last_report_at = excluded.last_report_at,
  version = COALESCE(NULLIF(excluded.version, ''), daily_usage.version),
  platform = COALESCE(NULLIF(excluded.platform, ''), daily_usage.platform),
  active_ms = MAX(daily_usage.active_ms, excluded.active_ms),
  session_count = MAX(daily_usage.session_count, excluded.session_count),
  sessions_json = CASE
    WHEN excluded.sessions_json <> '[]' THEN excluded.sessions_json
    ELSE daily_usage.sessions_json
  END
`;

const HOT_DAILY_UPSERT = `
INSERT INTO hot_update_daily (
  app, day, install_id, app_version, platform,
  content_checks, content_updates, content_failures,
  shell_checks, shell_installs, shell_failures, shell_rollbacks,
  shell_version, content_version, storage_bytes, shell_pending,
  first_report_at, last_report_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(app, day, install_id) DO UPDATE SET
  app_version = COALESCE(NULLIF(excluded.app_version, ''), hot_update_daily.app_version),
  platform = COALESCE(NULLIF(excluded.platform, ''), hot_update_daily.platform),
  content_checks = MAX(hot_update_daily.content_checks, excluded.content_checks),
  content_updates = MAX(hot_update_daily.content_updates, excluded.content_updates),
  content_failures = MAX(hot_update_daily.content_failures, excluded.content_failures),
  shell_checks = MAX(hot_update_daily.shell_checks, excluded.shell_checks),
  shell_installs = MAX(hot_update_daily.shell_installs, excluded.shell_installs),
  shell_failures = MAX(hot_update_daily.shell_failures, excluded.shell_failures),
  shell_rollbacks = MAX(hot_update_daily.shell_rollbacks, excluded.shell_rollbacks),
  shell_version = COALESCE(NULLIF(excluded.shell_version, ''), hot_update_daily.shell_version),
  content_version = COALESCE(NULLIF(excluded.content_version, ''), hot_update_daily.content_version),
  storage_bytes = MAX(hot_update_daily.storage_bytes, excluded.storage_bytes),
  shell_pending = excluded.shell_pending,
  last_report_at = excluded.last_report_at
`;

const HOT_INSTALL_UPDATE = `
UPDATE installations SET
  hot_shell_version = COALESCE(NULLIF(?, ''), hot_shell_version),
  hot_content_version = COALESCE(NULLIF(?, ''), hot_content_version),
  hot_storage_bytes = MAX(hot_storage_bytes, ?),
  hot_shell_pending = ?,
  hot_last_report_at = ?
WHERE app = ? AND install_id = ?
`;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function reportJson(data, status = 200) {
  return json(data, status, { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
}

/** Read a request body without ever materializing more than maxBytes in memory. */
async function readLimitedText(request, maxBytes) {
  const lengthHeader = request.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true };
  }
  if (!request.body) {
    const text = await request.text();
    return new TextEncoder().encode(text).length > maxBytes ? { tooLarge: true } : { text };
  }
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(merged) };
}

async function handleReport(request, env) {
  if (!env.DB) return reportJson({ ok: false, error: 'storage unavailable' }, 503);
  const read = await readLimitedText(request, MAX_BODY_BYTES);
  if (read.tooLarge) return reportJson({ ok: false, error: 'payload too large' }, 413);
  let payload;
  try {
    payload = JSON.parse(read.text);
  } catch {
    return reportJson({ ok: false, error: 'invalid JSON' }, 400);
  }

  const offsetHours = parseOffset(env.REPORT_TZ_OFFSET, 8);
  const now = Date.now();
  const today = dayKey(now, offsetHours);
  const validation = validateReport(payload, now, offsetHours, today);
  if (!validation.ok) return reportJson({ ok: false, error: validation.error }, 400);
  const report = validation.value;
  const data = report.data;
  const cf = request.cf || {};
  const asnValue = Number(cf.asn);
  const asn = Number.isFinite(asnValue) && asnValue > 0 ? Math.trunc(asnValue) : null;
  const connection = inspectNetwork(request);
  const geo = await resolveGeo(env, connection, cf, report.client_ipv4);

  const installArgs = [
    report.app,
    report.install_id,
    report.id_source,
    now,
    now,
    today,
    today,
    report.app_version,
    report.app_version,
    report.platform,
    data.os_name,
    data.os_version,
    data.device_manufacturer,
    data.device_model,
    data.webview_version,
    data.screen_width,
    data.screen_height,
    data.dpr,
    data.locale,
    data.language,
    data.timezone,
    data.network,
    data.is_native ? 1 : 0,
    data.is_pwa ? 1 : 0,
    sanitizeText(cf.country, 16),
    sanitizeText(cf.region, 64),
    sanitizeText(cf.city, 64),
    sanitizeText(cf.colo, 16),
    asn,
    connection.ip ? sanitizeText(connection.ip, 64) : null,
    connection.original_ip ? sanitizeText(connection.original_ip, 64) : null,
    connection.is_proxy,
    geo.country,
    geo.region,
    geo.city,
    geo.isp,
    geo.source,
    geo.ip,
    geo.updated_at,
    report.client_ipv4 || null,
  ];

  const statements = [
    env.DB.prepare(INSTALL_UPSERT).bind(...installArgs),
    env.DB.prepare(DAY_MARK_UPSERT).bind(
      report.app, today, report.install_id, report.app_version, report.platform, now, now,
    ),
  ];
  for (const usage of report.usage) {
    statements.push(env.DB.prepare(USAGE_UPSERT).bind(
      report.app,
      usage.day,
      report.install_id,
      report.app_version,
      report.platform,
      now,
      now,
      usage.active_ms,
      usage.session_count,
      JSON.stringify(usage.sessions || []),
    ));
  }
  if (report.type === 'hot' && report.hot) {
    const hot = report.hot;
    statements.push(env.DB.prepare(HOT_DAILY_UPSERT).bind(
      report.app,
      hot.day,
      report.install_id,
      report.app_version,
      report.platform,
      hot.content_checks,
      hot.content_updates,
      hot.content_failures,
      hot.shell_checks,
      hot.shell_installs,
      hot.shell_failures,
      hot.shell_rollbacks,
      hot.shell_version,
      hot.content_version,
      hot.storage_bytes,
      hot.shell_pending,
      now,
      now,
    ));
    statements.push(env.DB.prepare(HOT_INSTALL_UPDATE).bind(
      hot.shell_version,
      hot.content_version,
      hot.storage_bytes,
      hot.shell_pending,
      now,
      report.app,
      report.install_id,
    ));
  }

  try {
    await env.DB.batch(statements);
  } catch (error) {
    console.error('[usage-stats] report write failed', error);
    return reportJson({ ok: false, error: 'write failed' }, 500);
  }

  return reportJson({ ok: true, ts: now });
}

async function readJsonBody(request, maxBytes) {
  const read = await readLimitedText(request, maxBytes);
  if (read.tooLarge) return { error: 'payload too large', status: 413 };
  try {
    return { data: JSON.parse(read.text) };
  } catch {
    return { error: 'invalid JSON', status: 400 };
  }
}

function adminConfigured(env) {
  return Boolean(env.ADMIN_USERNAME && env.ADMIN_PASSWORD && env.SESSION_SECRET);
}

function originMatches(request, url) {
  const origin = request.headers.get('origin');
  return Boolean(origin) && origin === url.origin;
}

async function readAdminSession(request, env) {
  if (!adminConfigured(env)) return { error: 'admin not configured', status: 503 };
  const token = getSessionToken(request);
  if (!token) return { error: 'unauthorized', status: 401 };
  const payload = await verifySessionToken(token, env.SESSION_SECRET, undefined, env.ADMIN_USERNAME);
  if (!payload) return { error: 'unauthorized', status: 401 };
  return { username: payload.sub };
}

async function handleLogin(request, env, url) {
  if (!adminConfigured(env)) return json({ ok: false, error: 'admin not configured' }, 503);
  if (!originMatches(request, url)) return json({ ok: false, error: 'invalid origin' }, 403);
  if (!env.DB) return json({ ok: false, error: 'storage unavailable' }, 503);
  const body = await readJsonBody(request, 2048);
  if (body.error) return json({ ok: false, error: body.error }, body.status);
  const username = body.data && body.data.username;
  const password = body.data && body.data.password;
  if (typeof username !== 'string' || typeof password !== 'string'
      || username.length > 128 || password.length > 256) {
    return json({ ok: false, error: 'invalid credentials' }, 400);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(nowSec / 900) * 900;
  const ipHash = await hashClientIp(request, env.SESSION_SECRET);
  const throttleKey = `${username}:${ipHash}`;

  let throttleRow = null;
  try {
    const throttle = await env.DB.prepare(
      'SELECT window_start, failures FROM auth_throttle WHERE key = ?',
    ).bind(throttleKey).first();
    throttleRow = throttle || null;
  } catch (error) {
    console.error('[usage-stats] throttle read failed', error);
    return json({ ok: false, error: 'storage unavailable' }, 503);
  }
  if (throttleRow
      && numberOr(throttleRow.window_start, 0) === windowStart
      && numberOr(throttleRow.failures, 0) >= 5) {
    const retryAfter = windowStart + 900 - nowSec;
    return json({ ok: false, error: 'too many attempts' }, 429, { 'Retry-After': String(retryAfter) });
  }

  const [userOk, passwordOk] = await Promise.all([
    safeEqualText(username, env.ADMIN_USERNAME),
    safeEqualText(password, env.ADMIN_PASSWORD),
  ]);
  if (!userOk || !passwordOk) {
    try {
      await env.DB.prepare(`
        INSERT INTO auth_throttle (key, window_start, failures) VALUES (?, ?, 1)
        ON CONFLICT(key) DO UPDATE SET
          window_start = excluded.window_start,
          failures = CASE
            WHEN auth_throttle.window_start = excluded.window_start THEN auth_throttle.failures + 1
            ELSE 1
          END
      `).bind(throttleKey, windowStart).run();
    } catch (error) {
      console.error('[usage-stats] throttle write failed', error);
    }
    return json({ ok: false, error: 'invalid credentials' }, 401);
  }

  try {
    await env.DB.prepare('DELETE FROM auth_throttle WHERE key = ?').bind(throttleKey).run();
  } catch (error) {
    console.error('[usage-stats] throttle cleanup failed', error);
  }

  const token = await createSessionToken(env.ADMIN_USERNAME, env.SESSION_SECRET, nowSec);
  const secure = url.protocol === 'https:';
  return json({ ok: true, username: env.ADMIN_USERNAME }, 200, {
    'Set-Cookie': buildSessionCookie(token, secure),
  });
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function handleLogout(request, env, url) {
  if (!adminConfigured(env)) return json({ ok: false, error: 'admin not configured' }, 503);
  if (!originMatches(request, url)) return json({ ok: false, error: 'invalid origin' }, 403);
  return json({ ok: true }, 200, {
    'Set-Cookie': buildClearSessionCookie(url.protocol === 'https:'),
  });
}

function getFilters(url) {
  const app = url.searchParams.get('app') || 'all';
  if (app !== 'all' && !APPS.includes(app)) return { error: 'invalid app' };
  const rawDays = url.searchParams.get('days');
  const days = rawDays === null || rawDays === '' ? 30 : Number(rawDays);
  if (!Number.isInteger(days) || days < 1 || days > 180) return { error: 'invalid days' };
  return { app, days };
}

async function handleAdminApi(request, env, url) {
  const session = await readAdminSession(request, env);
  if (session.error) return json({ ok: false, error: session.error }, session.status);
  if (request.method !== 'GET') return json({ ok: false, error: 'method not allowed' }, 405);

  const filters = getFilters(url);
  if (filters.error) return json({ ok: false, error: filters.error }, 400);
  if (!env.DB) return json({ ok: false, error: 'storage unavailable' }, 503);
  const offsetHours = parseOffset(env.REPORT_TZ_OFFSET, 8);
  const today = dayKey(Date.now(), offsetHours);
  const options = { app: filters.app, days: filters.days, today, offsetHours };
  const cacheable = ADMIN_CACHEABLE_PATHS.has(url.pathname);
  const forceRefresh = url.searchParams.get('refresh') === '1';

  if (cacheable && !forceRefresh) {
    const hit = await cachedAdminResponse(await readAdminCache(url));
    if (hit) return hit;
  }

  try {
    let response;
    switch (url.pathname) {
      case '/admin/api/me':
        return json({ ok: true, username: env.ADMIN_USERNAME });
      case '/admin/api/overview':
        response = json(await getOverview(env.DB, options));
        break;
      case '/admin/api/breakdown': {
        const breakdown = await getBreakdown(env.DB, options.app, addDaysLocal(today, -(options.days - 1)), today);
        response = json({
          filters: { app: options.app, days: options.days, today, from_day: addDaysLocal(today, -(options.days - 1)) },
          ...breakdown,
        });
        break;
      }
      case '/admin/api/retention':
        response = json(await getRetentionPayload(env.DB, options));
        break;
      case '/admin/api/export': {
        const csv = await buildCsv(env.DB, options);
        const fromDay = addDaysLocal(today, -(options.days - 1));
        return new Response(csv, {
          status: 200,
          headers: {
            ...JSON_HEADERS,
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="usage-stats-${options.app}-${fromDay}_${today}.csv"`,
          },
        });
      }
      default:
        return json({ ok: false, error: 'not found' }, 404);
    }
    return cacheable ? await storeAdminCache(url, response) : response;
  } catch (error) {
    console.error('[usage-stats] admin API failed', error);
    return json({ ok: false, error: 'internal error' }, 500);
  }
}

function addDaysLocal(day, delta) {
  // Kept local to avoid adding another public helper only for route formatting.
  const [year, month, date] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, date + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  try {
    if (path === '/v1/report') {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: REPORT_CORS });
      }
      if (request.method !== 'POST') return reportJson({ ok: false, error: 'method not allowed' }, 405);
      return await handleReport(request, env);
    }

    if (path === '/health') {
      if (!env.DB) return json({ ok: false, service: 'usage-stats', db: false }, 503);
      try {
        await env.DB.prepare('SELECT 1 AS ok').first();
      } catch {
        return json({ ok: false, service: 'usage-stats', db: false }, 503);
      }
      return json({ ok: true, service: 'usage-stats', db: true });
    }

    if (path === '/admin/api/login') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
      return await handleLogin(request, env, url);
    }

    if (path === '/admin/api/logout') {
      if (request.method !== 'POST') return json({ ok: false, error: 'method not allowed' }, 405);
      return await handleLogout(request, env, url);
    }

    if (path.startsWith('/admin/api/')) return await handleAdminApi(request, env, url);

    return json({ ok: false, error: 'not found' }, 404);
  } catch (error) {
    console.error('[usage-stats] unhandled error', error);
    if (path === '/v1/report') return reportJson({ ok: false, error: 'internal error' }, 500);
    return json({ ok: false, error: 'internal error' }, 500);
  }
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
