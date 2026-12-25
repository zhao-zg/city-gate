import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  dayKey,
  dayRange,
  normalizeClientIpv4,
  parseOffset,
  validateReport,
} from '../src/validation.js';

const NOW = Date.UTC(2026, 0, 10, 2, 0, 0); // 2026-01-10 10:00 in UTC+8
const TODAY = dayKey(NOW, 8); // 2026-01-10
const YESTERDAY = addDays(TODAY, -1);

function dayTs(day, offsetHours = 8) {
  const [year, month, date] = day.split('-').map(Number);
  return Date.UTC(year, month - 1, date) - offsetHours * 3600000;
}

function payload(overrides = {}) {
  return {
    v: 1,
    app: 'bible',
    type: 'open',
    install_id: '1234567890abcdef',
    id_source: 'android_id',
    ts: NOW,
    app_version: '1.2.3',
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
    usage: [{ day: YESTERDAY, active_ms: 60000, session_count: 1 }],
    ...overrides,
  };
}

test('timezone helpers use the configured statistic day', () => {
  assert.equal(TODAY, '2026-01-10');
  assert.equal(dayKey(Date.UTC(2026, 0, 9, 16, 0, 0), 8), '2026-01-10');
  assert.equal(dayKey(Date.UTC(2026, 0, 9, 15, 59, 59), 8), '2026-01-09');
  assert.equal(addDays('2026-01-10', -1), '2026-01-09');
  assert.deepEqual(dayRange('2026-01-01', '2026-01-03'), ['2026-01-01', '2026-01-02', '2026-01-03']);
  assert.equal(parseOffset('8', 8), 8);
  assert.equal(parseOffset('99', 8), 8);
});

test('client_ipv4 keeps only public IPv4 hints and never rejects the report', () => {
  assert.equal(normalizeClientIpv4('8.8.8.8'), '8.8.8.8');
  assert.equal(normalizeClientIpv4(' 113.118.113.77 '), '113.118.113.77');
  for (const bad of [
    '', null, undefined, 123, '10.0.0.1', '172.16.0.1', '192.168.1.1', '127.0.0.1',
    '100.64.0.1', '169.254.1.1', '0.0.0.0', '224.0.0.1', '198.18.0.1', '203.0.113',
    '203.0.113.9', '198.51.100.7', '2408:8207::1', '1.2.3.4<script>',
  ]) {
    assert.equal(normalizeClientIpv4(bad), '', `reject ${String(bad)}`);
  }

  const result = validateReport(payload({ client_ipv4: '8.8.8.8' }), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.value.client_ipv4, '8.8.8.8');

  const rejectedHint = validateReport(payload({ client_ipv4: '10.0.0.1' }), NOW, 8, TODAY);
  assert.equal(rejectedHint.ok, true);
  assert.equal(rejectedHint.value.client_ipv4, '');
});

test('valid report is normalized for D1', () => {
  const result = validateReport(payload(), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.value.app, 'bible');
  assert.equal(result.value.usage.length, 1);
  assert.equal(result.value.data.screen_width, 1080);
  assert.equal(result.value.data.screen_height, 2400);
  assert.equal(result.value.data.dpr, 2.625);
  assert.equal(result.value.data.is_native, true);
  assert.equal(result.value.platform, 'android');
});

test('timestamp usage days are accepted and normalized to the server reporting day', () => {
  const result = validateReport(payload({
    usage: [
      { day_ts: dayTs(YESTERDAY), active_ms: 100, session_count: 2 },
      { day_ts: dayTs(YESTERDAY), active_ms: 300, session_count: 1 },
    ],
  }), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.usage, [{ day: YESTERDAY, active_ms: 300, session_count: 2 }]);
});

test('invalid or non-past usage timestamps are rejected', () => {
  for (const bad of [0, -1, 1.5, '2026-01-09', dayTs(TODAY), dayTs(addDays(TODAY, 1)), null]) {
    const result = validateReport(payload({
      usage: [{ day_ts: bad, active_ms: 100, session_count: 1 }],
    }), NOW, 8, TODAY);
    assert.equal(result.ok, false, `day_ts ${bad} should be rejected`);
  }
  const tooOld = validateReport(payload({
    usage: [{ day_ts: dayTs('2025-01-01'), active_ms: 100, session_count: 1 }],
  }), NOW, 8, TODAY);
  assert.equal(tooOld.ok, false);
});

test('invalid identifiers, app, version and usage days are rejected', () => {
  assert.equal(validateReport(payload({ app: 'unknown' }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ v: 2 }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ install_id: 'short' }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ install_id: 'bad id with spaces' }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ id_source: 'impossible' }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ usage: [{ day: TODAY, active_ms: 1, session_count: 1 }] }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ usage: [{ day: '2025-01-01', active_ms: 1, session_count: 1 }] }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ usage: [{ day: YESTERDAY, active_ms: 86400001, session_count: 1 }] }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({ usage: 'nope' }), NOW, 8, TODAY).ok, false);
});

test('sg is an accepted app', () => {
  const result = validateReport(payload({ app: 'sg' }), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.value.app, 'sg');
});

test('duplicate usage days are merged with max semantics before storing', () => {
  const result = validateReport(payload({
    usage: [
      { day: YESTERDAY, active_ms: 100, session_count: 2 },
      { day: YESTERDAY, active_ms: 300, session_count: 1 },
    ],
  }), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.usage, [{ day: YESTERDAY, active_ms: 300, session_count: 2 }]);
});

test('bad screen dimensions do not reject the report', () => {
  const result = validateReport(payload({
    data: { ...payload().data, screen: { width: -1, height: 'x', dpr: 100 } },
  }), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.value.data.screen_width, null);
  assert.equal(result.value.data.screen_height, null);
  assert.equal(result.value.data.dpr, null);
});

test('per-session usage durations are validated and sorted', () => {
  const start = dayTs(YESTERDAY) + 10 * 3600000;
  const result = validateReport(payload({
    usage: [{
      day: YESTERDAY,
      active_ms: 300000,
      session_count: 2,
      sessions: [
        {
          started_at: start + 200000,
          ended_at: start + 320000,
          duration_ms: 120000,
          background_ms: 30000,
        },
        {
          started_at: start,
          ended_at: start + 100000,
          duration_ms: 100000,
        },
      ],
    }],
  }), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.usage[0].sessions, [
    { started_at: start, ended_at: start + 100000, duration_ms: 100000, background_ms: 0 },
    { started_at: start + 200000, ended_at: start + 320000, duration_ms: 120000, background_ms: 30000 },
  ]);
});

test('malformed session entries are rejected', () => {
  const start = dayTs(YESTERDAY) + 10 * 3600000;
  const valid = {
    started_at: start,
    ended_at: start + 60000,
    duration_ms: 60000,
    background_ms: 0,
  };
  const cases = [
    'not-an-array',
    ['not-an-object'],
    [{ ...valid, started_at: 0 }],
    [{ ...valid, started_at: 1.5 }],
    [{ ...valid, ended_at: start - 1 }],
    [{ ...valid, duration_ms: -1 }],
    [{ ...valid, duration_ms: 86400001 }],
    [{ ...valid, background_ms: 60001 }],
    [{ ...valid, background_ms: -1 }],
    new Array(1001).fill(valid),
  ];
  for (const sessions of cases) {
    const result = validateReport(payload({
      usage: [{ day: YESTERDAY, active_ms: 60000, session_count: 1, sessions }],
    }), NOW, 8, TODAY);
    assert.equal(result.ok, false, JSON.stringify(sessions).slice(0, 80));
  }
});

test('hot reports validate the hot block and ignore usage', () => {
  const validHot = {
    day_ts: dayTs(TODAY),
    content_checks: 3,
    content_updates: 1,
    content_failures: 0,
    shell_checks: 2,
    shell_installs: 1,
    shell_failures: 0,
    shell_rollbacks: 0,
    shell_version: ' shell-v2 ',
    content_version: 'content-v9',
    storage_bytes: 12.9,
    shell_pending: true,
  };
  const result = validateReport(payload({
    type: 'hot',
    hot: validHot,
    usage: [{ day: YESTERDAY, active_ms: 60000, session_count: 1 }],
  }), NOW, 8, TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.value.type, 'hot');
  assert.deepEqual(result.value.usage, []);
  assert.deepEqual(result.value.hot, {
    day: TODAY,
    content_checks: 3,
    content_updates: 1,
    content_failures: 0,
    shell_checks: 2,
    shell_installs: 1,
    shell_failures: 0,
    shell_rollbacks: 0,
    storage_bytes: 12,
    shell_version: 'shell-v2',
    content_version: 'content-v9',
    shell_pending: 1,
  });

  assert.equal(validateReport(payload({ type: 'hot' }), NOW, 8, TODAY).ok, false);
  assert.equal(validateReport(payload({
    type: 'hot', hot: { ...validHot, day_ts: dayTs(addDays(TODAY, 1)) },
  }), NOW, 8, TODAY).error, 'hot day in future');
  assert.equal(validateReport(payload({
    type: 'hot', hot: { ...validHot, day_ts: dayTs(addDays(TODAY, -8)) },
  }), NOW, 8, TODAY).error, 'hot day too old');
  assert.equal(validateReport(payload({
    type: 'hot', hot: { ...validHot, content_failures: -1 },
  }), NOW, 8, TODAY).error, 'invalid hot content_failures');
  assert.equal(validateReport(payload({
    type: 'hot', hot: { ...validHot, shell_installs: 'x' },
  }), NOW, 8, TODAY).error, 'invalid hot shell_installs');
});
