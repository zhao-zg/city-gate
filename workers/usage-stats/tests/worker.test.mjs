import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest } from '../src/worker.js';
import { MAX_BODY_BYTES, addDays, dayKey } from '../src/validation.js';
import { SESSION_COOKIE, createSessionToken } from '../src/auth.js';

class FakeStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
  }
  bind(...args) {
    this.args = args;
    return this;
  }
  async first() {
    this.db.calls.push({ method: 'first', sql: this.sql, args: this.args });
    const result = this.db.firstResult;
    return typeof result === 'function' ? result(this.sql, this.args) : result;
  }
  async run() {
    this.db.calls.push({ method: 'run', sql: this.sql, args: this.args });
    return { success: true, meta: {} };
  }
  async all() {
    this.db.calls.push({ method: 'all', sql: this.sql, args: this.args });
    return { results: [] };
  }
}

class FakeD1 {
  constructor() {
    this.calls = [];
    this.batchCalls = [];
    this.firstResult = null;
  }
  prepare(sql) {
    return new FakeStatement(this, sql);
  }
  async batch(statements) {
    this.batchCalls.push(statements.map((statement) => ({
      sql: statement.sql,
      args: statement.args,
    })));
    return statements.map(() => ({ success: true }));
  }
}

function env(overrides = {}) {
  return {
    DB: new FakeD1(),
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'correct horse battery staple',
    SESSION_SECRET: 'test-session-secret',
    REPORT_TZ_OFFSET: '0',
    ...overrides,
  };
}

function reportPayload() {
  const today = dayKey(Date.now(), 0);
  const yesterday = addDays(today, -1);
  const [year, month, date] = yesterday.split('-').map(Number);
  const sessionStart = Date.UTC(year, month - 1, date, 2, 0, 0);
  return {
    v: 1,
    app: 'bible',
    type: 'open',
    install_id: '1234567890abcdef',
    id_source: 'android_id',
    ts: Date.now(),
    app_version: '1.0.3',
    platform: 'android',
    data: {
      os_name: 'Android',
      os_version: '13',
      device_model: 'Pixel 7',
      device_manufacturer: 'Google',
      webview_version: '120.0',
      screen: { width: 1080, height: 2400, dpr: 2.625 },
      locale: 'zh-CN',
      language: 'zh-CN',
      timezone: 'Asia/Shanghai',
      network: 'wifi',
      is_native: true,
      is_pwa: false,
    },
    usage: [{
      day_ts: Date.UTC(year, month - 1, date),
      active_ms: 60000,
      session_count: 1,
      sessions: [{
        started_at: sessionStart,
        ended_at: sessionStart + 60000,
        duration_ms: 60000,
        background_ms: 15000,
      }],
    }],
  };
}

function post(path, body, headers = {}, base = 'https://usage.example') {
  return new Request(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('report endpoint validates, writes an idempotent batch and has CORS', async () => {
  const envv = env();
  const response = await handleRequest(post('/v1/report', reportPayload(), {
    Origin: 'https://bible.example',
    'CF-Connecting-IP': '198.51.100.7',
  }), envv);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.day, undefined);
  assert.equal(typeof body.ts, 'number');
  assert.equal(envv.DB.batchCalls.length, 1);
  assert.equal(envv.DB.batchCalls[0].length, 3);
  assert.match(envv.DB.batchCalls[0][0].sql, /INSERT INTO installations/);
  assert.match(envv.DB.batchCalls[0][0].sql, /ON CONFLICT\(app, install_id\) DO UPDATE/);
  assert.match(envv.DB.batchCalls[0][1].sql, /INSERT INTO daily_usage/);
  assert.match(envv.DB.batchCalls[0][2].sql, /ON CONFLICT\(app, day, install_id\)/);
  const args = envv.DB.batchCalls[0][0].args;
  assert.equal(args[0], 'bible');
  assert.equal(args[1], '1234567890abcdef');
  assert.equal(args[2], 'android_id');
  assert.equal(args[22], 1); // is_native
  assert.equal(args[23], 0); // is_pwa
  assert.equal(args[29], '198.51.100.7'); // connection IP
  assert.equal(args[30], '198.51.100.7'); // original IP equals direct connection
  assert.equal(args[31], 0); // no proxy signal
  assert.equal(args[32], ''); // geo_country falls back to cf (empty in tests)
  assert.equal(args[33], '');
  assert.equal(args[34], '');
  assert.equal(args[35], ''); // geo_isp
  assert.equal(args[36], 'cf'); // geo_source
  assert.equal(args[37], '198.51.100.7'); // geo_ip
  assert.equal(typeof args[38], 'number'); // geo_updated_at
  assert.equal(args[39], null); // client_ipv4 absent
  assert.equal(envv.DB.batchCalls[0][2].args[9],
    JSON.stringify(reportPayload().usage[0].sessions));
});

test('report stores private client_ipv4 hints as NULL without rejecting', async () => {
  const envv = env();
  const body = { ...reportPayload(), client_ipv4: '192.168.1.5' };
  const response = await handleRequest(post('/v1/report', body), envv);
  assert.equal(response.status, 200);
  assert.equal(envv.DB.batchCalls[0][0].args[39], null);
});

test('report accepts a public client_ipv4 hint and uses it for geo when the connection IP is IPv6', async () => {
  const envv = env();
  const body = { ...reportPayload(), client_ipv4: '113.118.113.77' };
  const response = await handleRequest(post('/v1/report', body, {
    'CF-Connecting-IP': '240e:3b7:100::1',
  }), envv);
  assert.equal(response.status, 200);
  const args = envv.DB.batchCalls[0][0].args;
  assert.equal(args[39], '113.118.113.77');
  assert.equal(args[37], '113.118.113.77'); // geo_ip follows the client hint
});

test('report bodies above the old 16 KiB limit are accepted', async () => {
  const envv = env();
  const padded = JSON.stringify(reportPayload()) + ' '.repeat(20000);
  const response = await handleRequest(post('/v1/report', padded), envv);
  assert.equal(response.status, 200);
});

test('proxy forwarding headers supply the original IP', async () => {
  const envv = env();
  const response = await handleRequest(post('/v1/report', reportPayload(), {
    'CF-Connecting-IP': '10.0.0.1',
    'X-Forwarded-For': '203.0.113.9, 10.0.0.1',
  }), envv);
  assert.equal(response.status, 200);
  const args = envv.DB.batchCalls[0][0].args;
  assert.equal(args[29], '10.0.0.1');
  assert.equal(args[30], '203.0.113.9');
  assert.equal(args[31], 1);
  assert.equal(args[37], '203.0.113.9'); // geo lookup follows original_ip
});

test('report resolves CN geo from a GEO_KV xdb and falls back to cf otherwise', async () => {
  const HEADER = 256;
  const VECTOR = 256 * 256 * 8;
  const ENTRY = 14;
  const region = '中国|广东省|深圳市|电信|CN';
  const regionBytes = new TextEncoder().encode(region);
  const buffer = new ArrayBuffer(HEADER + VECTOR + ENTRY + regionBytes.byteLength);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setUint16(0, 3, true);
  view.setUint16(16, 4, true);
  const indexStart = HEADER + VECTOR;
  // 113.118.113.0 - 113.118.113.255, stored little-endian in the xdb index.
  view.setUint32(indexStart, 0x71767100, true);
  view.setUint32(indexStart + 4, 0x717671ff, true);
  view.setUint16(indexStart + 8, regionBytes.byteLength, true);
  view.setUint32(indexStart + 10, indexStart + ENTRY, true);
  bytes.set(regionBytes, indexStart + ENTRY);
  const vectorOffset = HEADER + 113 * 256 * 8 + 118 * 8;
  view.setUint32(vectorOffset, indexStart, true);
  view.setUint32(vectorOffset + 4, indexStart + ENTRY, true);
  const envv = env({
    GEO_KV: {
      async get(key) {
        if (key !== 'ip2region_v4.xdb') return null;
        return buffer.slice(0);
      },
    },
  });
  const response = await handleRequest(post('/v1/report', reportPayload(), {
    'CF-Connecting-IP': '113.118.113.77',
  }), envv);
  assert.equal(response.status, 200);
  const args = envv.DB.batchCalls[0][0].args;
  assert.equal(args[32], 'CN');
  assert.equal(args[33], '广东省');
  assert.equal(args[34], '深圳市');
  assert.equal(args[35], '电信');
  assert.equal(args[36], 'ip2region');
  assert.equal(args[37], '113.118.113.77');
});

test('report preflight/health and failure responses are well formed', async () => {
  const preflight = await handleRequest(new Request('https://usage.example/v1/report', {
    method: 'OPTIONS',
  }), env());
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);

  const healthEnv = env();
  healthEnv.DB.firstResult = { ok: 1 };
  const health = await handleRequest(new Request('https://usage.example/health'), healthEnv);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).db, true);
  assert.equal((await handleRequest(new Request('https://usage.example/health'), {})).status, 503);

  const noDb = await handleRequest(post('/v1/report', reportPayload()), env({ DB: null }));
  assert.equal(noDb.status, 503);

  const badApp = await handleRequest(post('/v1/report', { ...reportPayload(), app: 'nope' }), env());
  assert.equal(badApp.status, 400);

  const tooLarge = await handleRequest(post('/v1/report', 'x'.repeat(MAX_BODY_BYTES + 1)), env());
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.headers.get('access-control-allow-origin'), '*');

  const getReport = await handleRequest(new Request('https://usage.example/v1/report'), env());
  assert.equal(getReport.status, 405);
});

test('admin API is closed without a session and login checks Origin and credentials', async () => {
  const envv = env();
  const unauthorized = await handleRequest(new Request('https://usage.example/admin/api/overview'), envv);
  assert.equal(unauthorized.status, 401);

  const noOrigin = await handleRequest(post('/admin/api/login', {
    username: 'admin',
    password: 'correct horse battery staple',
  }), envv);
  assert.equal(noOrigin.status, 403);

  const wrongOrigin = await handleRequest(post('/admin/api/login', {
    username: 'admin',
    password: 'correct horse battery staple',
  }, { Origin: 'https://evil.example' }), envv);
  assert.equal(wrongOrigin.status, 403);

  const badCreds = await handleRequest(post('/admin/api/login', {
    username: 'admin',
    password: 'wrong',
  }, { Origin: 'https://usage.example' }), envv);
  assert.equal(badCreds.status, 401);
  assert.ok(envv.DB.calls.some((call) => call.method === 'run' && /INSERT INTO auth_throttle/.test(call.sql)));

  const ok = await handleRequest(post('/admin/api/login', {
    username: 'admin',
    password: 'correct horse battery staple',
  }, { Origin: 'https://usage.example' }), envv);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /usage_admin_session=/);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
  assert.equal(ok.headers.get('cache-control'), 'no-store');

  const unconfigured = await handleRequest(post('/admin/api/login', {
    username: 'admin',
    password: 'x',
  }, { Origin: 'https://usage.example' }), env({ ADMIN_PASSWORD: undefined }));
  assert.equal(unconfigured.status, 503);
});

test('login is throttled per account+IP window', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(nowSec / 900) * 900;
  const envv = env();
  envv.DB.firstResult = (sql) => {
    if (/FROM auth_throttle/.test(sql)) return { window_start: windowStart, failures: 5 };
    return null;
  };
  const response = await handleRequest(post('/admin/api/login', {
    username: 'admin',
    password: 'correct horse battery staple',
  }, {
    Origin: 'https://usage.example',
    'CF-Connecting-IP': '203.0.113.10',
  }), envv);
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('retry-after')) > 0);
});

test('logout clears the cookie and requires same-origin', async () => {
  const envv = env();
  const response = await handleRequest(post('/admin/api/logout', {}, {
    Origin: 'https://usage.example',
  }), envv);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('set-cookie'), /Max-Age=0/);
  const cross = await handleRequest(post('/admin/api/logout', {}, {
    Origin: 'https://evil.example',
  }), envv);
  assert.equal(cross.status, 403);
});

test('admin overview is cached in the Cloudflare cache and refresh bypasses it', async () => {
  const envv = env();
  const token = await createSessionToken('admin', envv.SESSION_SECRET);
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(request) {
        const hit = store.get(request.url);
        return hit ? hit.clone() : undefined;
      },
      async put(request, response) {
        store.set(request.url, response.clone());
      },
    },
  };

  try {
    const request = (extra = '') => new Request(
      `https://usage.example/admin/api/overview?app=all&days=7${extra}`,
      { headers: { cookie: `${SESSION_COOKIE}=${token}` } },
    );

    const first = await handleRequest(request(), envv);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-usage-cache'), 'MISS');
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.equal(store.size, 1);
    const callsAfterFirst = envv.DB.calls.length;
    assert.ok(callsAfterFirst > 0);

    const second = await handleRequest(request(), envv);
    assert.equal(second.status, 200);
    assert.equal(second.headers.get('x-usage-cache'), 'HIT');
    assert.equal(second.headers.get('cache-control'), 'no-store');
    assert.equal(envv.DB.calls.length, callsAfterFirst);

    const refreshed = await handleRequest(request('&refresh=1'), envv);
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.headers.get('x-usage-cache'), 'MISS');
    assert.ok(envv.DB.calls.length > callsAfterFirst);
    assert.equal(store.size, 1);
  } finally {
    delete globalThis.caches;
  }
});

test('hot report writes hot_update_daily and installation hot snapshot', async () => {
  const envv = env();
  const today = dayKey(Date.now(), 0);
  const [year, month, date] = today.split('-').map(Number);
  const body = reportPayload();
  body.type = 'hot';
  delete body.usage;
  body.hot = {
    day_ts: Date.UTC(year, month - 1, date),
    content_checks: 5,
    content_updates: 2,
    content_failures: 1,
    shell_checks: 4,
    shell_installs: 1,
    shell_failures: 0,
    shell_rollbacks: 0,
    shell_version: 'shell-v2',
    content_version: 'content-v9',
    storage_bytes: 2048,
    shell_pending: true,
  };
  const response = await handleRequest(post('/v1/report', body), envv);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  assert.equal(envv.DB.batchCalls.length, 1);
  const batch = envv.DB.batchCalls[0];
  assert.equal(batch.length, 4);
  assert.match(batch[2].sql, /INSERT INTO hot_update_daily/);
  assert.match(batch[2].sql, /ON CONFLICT\(app, day, install_id\) DO UPDATE/);
  const hotArgs = batch[2].args;
  assert.equal(hotArgs[0], 'bible');
  assert.equal(hotArgs[1], today);
  assert.equal(hotArgs[2], '1234567890abcdef');
  assert.equal(hotArgs[5], 5);
  assert.equal(hotArgs[6], 2);
  assert.equal(hotArgs[7], 1);
  assert.equal(hotArgs[8], 4);
  assert.equal(hotArgs[9], 1);
  assert.equal(hotArgs[10], 0);
  assert.equal(hotArgs[11], 0);
  assert.equal(hotArgs[12], 'shell-v2');
  assert.equal(hotArgs[13], 'content-v9');
  assert.equal(hotArgs[14], 2048);
  assert.equal(hotArgs[15], 1);
  assert.match(batch[3].sql, /UPDATE installations/);
  assert.match(batch[3].sql, /hot_shell_version = COALESCE/);
  assert.deepEqual(batch[3].args.slice(0, 4), ['shell-v2', 'content-v9', 2048, 1]);
  assert.equal(batch[3].args[5], 'bible');
  assert.equal(batch[3].args[6], '1234567890abcdef');
});

test('hot report rejects invalid hot blocks', async () => {
  const envv = env();
  const body = reportPayload();
  body.type = 'hot';
  delete body.usage;
  body.hot = { day_ts: Date.now(), content_checks: -1 };
  const response = await handleRequest(post('/v1/report', body), envv);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid hot content_checks');
  assert.equal(envv.DB.batchCalls.length, 0);
});
