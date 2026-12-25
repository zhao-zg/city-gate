import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAppSummaries,
  getBreakdown,
  getCompare,
  getHotSummary,
  getSeries,
  getSummaryStat,
} from '../src/stats.js';

function statsDb(handler) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        async all() {
          calls.push({ sql, args: this.args });
          return { results: handler(sql, this.args) || [] };
        },
      };
    },
  };
}

test('getSeries calculates active days and rolling WAU/MAU in JavaScript', async () => {
  const activeRows = [
    { day: '2025-12-07', app: 'bible', install_id: 'e', active_ms: 0, session_count: 0 },
    { day: '2025-12-20', app: 'bible', install_id: 'b', active_ms: 0, session_count: 0 },
    { day: '2025-12-30', app: 'bible', install_id: 'd', active_ms: 0, session_count: 0 },
    { day: '2026-01-05', app: 'bible', install_id: 'a', active_ms: 1000, session_count: 2 },
    { day: '2026-01-06', app: 'bible', install_id: 'a', active_ms: 0, session_count: 1 },
  ];
  const newRows = [{ day: '2026-01-05', new: 2 }];
  const db = statsDb((sql) => (/FROM installations/.test(sql) ? newRows : activeRows));

  const series = await getSeries(db, 'bible', '2026-01-05', '2026-01-06');

  assert.deepEqual(series, [
    {
      day: '2026-01-05',
      active: 1,
      new: 2,
      wau: 2,
      mau: 4,
      active_ms: 1000,
      sessions: 2,
      active_days: 1,
    },
    {
      day: '2026-01-06',
      active: 1,
      new: 0,
      wau: 1,
      mau: 3,
      active_ms: 0,
      sessions: 1,
      active_days: 0,
    },
  ]);
  assert.equal(db.calls.length, 2);
  assert.equal(db.calls.some((call) => /WITH RECURSIVE/.test(call.sql)), false);
});

test('getAppSummaries is shared by cards, compare and all-app totals', async () => {
  const installRows = [
    { app: 'bible', total_devices: 10, new_today: 1, new_7d: 2, new_30d: 3 },
    { app: 'sg', total_devices: 5, new_today: 0, new_7d: 1, new_30d: 4 },
  ];
  const activeRows = [
    {
      app: 'bible',
      today_active: 2,
      active_7d: 4,
      active_30d: 6,
      total_active_ms: 1000,
      total_sessions: 5,
      active_device_days: 3,
    },
    {
      app: 'sg',
      today_active: 1,
      active_7d: 2,
      active_30d: 3,
      total_active_ms: 2000,
      total_sessions: 4,
      active_device_days: 2,
    },
  ];
  const db = statsDb((sql) => (/FROM installations/.test(sql) ? installRows : activeRows));

  const summaries = await getAppSummaries(db, '2025-12-07', '2026-01-05');
  assert.equal(db.calls.length, 2);
  assert.equal(summaries.bible.total_devices, 10);
  assert.equal(summaries.bible.active_7d, 4);
  assert.equal(summaries.sg.total_sessions, 4);
  assert.equal(summaries.cx.total_devices, 0);

  const compare = await getCompare(db, '2025-12-07', '2026-01-05', summaries);
  assert.deepEqual(compare.map((row) => row.app), ['bible', 'cx', 'books', 'sg']);
  assert.equal(compare.find((row) => row.app === 'bible').avg_session_ms, 200);
  assert.equal(compare.find((row) => row.app === 'sg').avg_daily_active_ms, 1000);

  const total = await getSummaryStat(db, 'all', '2025-12-07', '2026-01-05');
  assert.equal(total.total_devices, 15);
  assert.equal(total.today_active, 3);
  assert.equal(total.total_active_ms, 3000);
  assert.equal(total.total_sessions, 9);
});

test('getBreakdown aggregates installs and daily rows without one query per dimension', async () => {
  const installRows = [
    {
      app: 'bible', install_id: 'a1', last_version: '1.0.3', is_native: 1, is_pwa: 0,
      os_name: 'Android', os_version: '13', webview_version: '13.0',
      device_manufacturer: 'Xiaomi', device_model: 'M2012', screen_width: 1080, screen_height: 2400,
      locale: 'zh-CN', language: 'zh', timezone: 'Asia/Shanghai', network: 'wifi',
      id_source: 'android_id', is_proxy: 0, original_ip: '203.0.113.10',
      country: 'HK', region: 'Hong Kong', city: 'Hong Kong',
    },
    {
      app: 'bible', install_id: 'b1', last_version: '1.0.2', is_native: 0, is_pwa: 1,
      os_name: null, os_version: null, webview_version: null,
      device_manufacturer: null, device_model: null, screen_width: null, screen_height: null,
      locale: null, language: null, timezone: null, network: null,
      id_source: 'uuid', is_proxy: 1, original_ip: '203.0.113.20',
      country: 'US', region: 'California', city: 'Los Angeles',
    },
    {
      app: 'sg', install_id: 'c1', last_version: '', is_native: 0, is_pwa: 0,
      os_name: 'iOS', os_version: '17', webview_version: '',
      device_manufacturer: 'Apple', device_model: 'iPhone', screen_width: 1170, screen_height: 2532,
      locale: 'zh-CN', language: 'zh', timezone: 'Asia/Shanghai', network: '5g',
      id_source: 'uuid', is_proxy: null, original_ip: null,
      country: '', region: null, city: '',
    },
    {
      app: 'sg', install_id: 'd1', last_version: '2.0.0', is_native: 1, is_pwa: 0,
      os_name: 'Android', os_version: '14', webview_version: '14.0',
      device_manufacturer: 'Xiaomi', device_model: 'M2012', screen_width: 1080, screen_height: 2400,
      locale: 'en-US', language: 'en', timezone: 'UTC', network: 'wifi',
      id_source: 'android_id', is_proxy: 0, original_ip: null,
      country: 'HK', region: 'Hong Kong', city: 'Hong Kong',
    },
  ];
  const dailyRows = [
    {
      app: 'bible', install_id: 'a1', version: '1.0.3', platform: 'android',
      sessions_json: JSON.stringify([
        { started_at: 1, ended_at: 2, duration_ms: 30000, background_ms: 0 },
        { started_at: 2, ended_at: 3, duration_ms: 700000, background_ms: 360000 },
      ]),
    },
    {
      app: 'bible', install_id: 'b1', version: '1.0.2', platform: 'pwa',
      sessions_json: 'not-json',
    },
    {
      app: 'sg', install_id: 'c1', version: '', platform: 'web',
      sessions_json: '[]',
    },
  ];
  const db = statsDb((sql) => (/FROM installations/.test(sql) ? installRows : dailyRows));

  const result = await getBreakdown(db, 'all', '2026-01-05', '2026-01-06');
  assert.equal(db.calls.length, 2);

  const counts = (rows) => Object.fromEntries(rows.map((row) => [row.label, row.count]));
  assert.deepEqual(counts(result.platforms), { android: 2, pwa: 1, web: 1 });
  assert.deepEqual(counts(result.platforms_active), { android: 1, pwa: 1, web: 1 });
  assert.deepEqual(counts(result.versions_all), { '1.0.2': 1, '1.0.3': 1, '2.0.0': 1, '未知': 1 });
  assert.deepEqual(result.versions_active, [
    { version: '1.0.2', platform: 'pwa', active: 1 },
    { version: '1.0.3', platform: 'android', active: 1 },
    { version: '未知', platform: 'web', active: 1 },
  ]);
  assert.deepEqual(result.countries, [
    { label: 'HK', count: 2, active: 1 },
    { label: 'US', count: 1, active: 1 },
    { label: '未知', count: 1, active: 1 },
  ]);
  assert.deepEqual(result.session_stats, {
    sessions: 2,
    total_ms: 730000,
    avg_ms: 365000,
    background_sessions: 1,
    background_ms: 360000,
  });
  assert.deepEqual(result.session_durations, [
    { label: '<1 分钟', count: 1, total_ms: 30000 },
    { label: '5–15 分钟', count: 1, total_ms: 700000 },
  ]);
  assert.deepEqual(counts(result.proxy), { '未检测到代理': 2, '使用代理': 1, '未知': 1 });
  assert.deepEqual(counts(result.id_sources), { android_id: 2, uuid: 2 });
  assert.deepEqual(counts(result.screens), { '1080×2400': 2, '1170×2532': 1, '未知': 1 });
  assert.deepEqual(counts(result.geo_locations), {
    'HK · 香港特别行政区 · 香港': 2,
    'US · California · Los Angeles': 1,
    '未知': 1,
  });
  assert.deepEqual(counts(result.geo_sources), { '未知': 4 });
});

test('getBreakdown prefers geo_* columns and reports geo sources', async () => {
  const installRows = [
    {
      app: 'bible', install_id: 'g1', last_version: '1.0.3', is_native: 1, is_pwa: 0,
      os_name: 'Android', os_version: '13', webview_version: '13.0',
      device_manufacturer: 'Xiaomi', device_model: 'M2012', screen_width: 1080, screen_height: 2400,
      locale: 'zh-CN', language: 'zh', timezone: 'Asia/Shanghai', network: 'wifi',
      id_source: 'android_id', is_proxy: 0, original_ip: '113.118.113.77',
      client_ipv4: '113.118.113.77',
      country: 'US', region: 'California', city: 'San Jose',
      geo_country: 'CN', geo_region: '广东省', geo_city: '深圳市', geo_isp: '电信',
      geo_source: 'ip2region',
    },
    {
      app: 'bible', install_id: 'g2', last_version: '1.0.3', is_native: 0, is_pwa: 1,
      os_name: 'Android', os_version: '13', webview_version: '13.0',
      device_manufacturer: 'Xiaomi', device_model: 'M2012', screen_width: 1080, screen_height: 2400,
      locale: 'en-US', language: 'en', timezone: 'UTC', network: 'wifi',
      id_source: 'uuid', is_proxy: 0, original_ip: '8.8.8.8',
      client_ipv4: '8.8.8.8',
      country: 'US', region: 'California', city: 'San Jose',
      geo_country: 'US', geo_region: 'California', geo_city: 'San Jose', geo_isp: '',
      geo_source: 'cf',
    },
    {
      app: 'bible', install_id: 'g3', last_version: '1.0.3', is_native: 0, is_pwa: 0,
      os_name: null, os_version: null, webview_version: null,
      device_manufacturer: null, device_model: null, screen_width: null, screen_height: null,
      locale: null, language: null, timezone: null, network: null,
      id_source: 'uuid', is_proxy: null, original_ip: null,
      client_ipv4: null,
      country: 'HK', region: 'Hong Kong', city: 'Hong Kong',
      geo_country: '', geo_region: null, geo_city: '', geo_isp: '',
      geo_source: '',
    },
  ];
  const dailyRows = [
    {
      app: 'bible', install_id: 'g1', version: '1.0.3', platform: 'android',
      sessions_json: '[]',
    },
  ];
  const db = statsDb((sql) => (/FROM installations/.test(sql) ? installRows : dailyRows));

  const result = await getBreakdown(db, 'all', '2026-01-05', '2026-01-06');
  const counts = (rows) => Object.fromEntries(rows.map((row) => [row.label, row.count]));
  assert.deepEqual(counts(result.countries), { CN: 1, HK: 1, US: 1 });
  assert.deepEqual(counts(result.cities), { 'San Jose': 1, 深圳市: 1, '香港': 1 });
  assert.deepEqual(counts(result.geo_locations), {
    'CN · 广东省 · 深圳市': 1,
    'US · California · San Jose': 1,
    'HK · 香港特别行政区 · 香港': 1,
  });
  assert.deepEqual(counts(result.geo_sources), {
    'ip2region（国内库）': 1,
    'Cloudflare 兜底': 1,
    '未知': 1,
  });
  assert.deepEqual(counts(result.client_ipv4s), {
    '113.118.113.77': 1,
    '8.8.8.8': 1,
    '未知': 1,
  });
});

test('getBreakdown merges Chinese and English labels of the same place', async () => {
  const installRows = [
    {
      app: 'bible', install_id: 'cn1', is_native: 1, is_pwa: 0,
      country: 'CN', region: 'Guangdong', city: 'Shenzhen',
      geo_country: 'CN', geo_region: '广东省', geo_city: '深圳市', geo_source: 'ip2region',
    },
    {
      app: 'bible', install_id: 'cn2', is_native: 1, is_pwa: 0,
      country: 'CN', region: 'Shaanxi', city: 'Xi’an',
      geo_country: '', geo_region: '', geo_city: '', geo_source: 'cf',
    },
    {
      app: 'bible', install_id: 'cn3', is_native: 0, is_pwa: 1,
      country: 'CN', region: 'Shaanxi', city: '西安市',
      geo_country: '', geo_region: '', geo_city: '', geo_source: 'cf',
    },
    {
      app: 'bible', install_id: 'cn4', is_native: 1, is_pwa: 0,
      country: 'CN', region: 'Guangdong', city: 'Guangzhou',
      geo_country: '', geo_region: '', geo_city: '', geo_source: 'cf',
    },
    {
      app: 'bible', install_id: 'us1', is_native: 1, is_pwa: 0,
      country: 'US', region: 'California', city: 'San Jose',
      geo_country: '', geo_region: '', geo_city: '', geo_source: 'cf',
    },
  ];
  const dailyRows = [
    { app: 'bible', install_id: 'cn1', version: '1.0.3', platform: 'android', sessions_json: '[]' },
  ];
  const db = statsDb((sql) => (/FROM installations/.test(sql) ? installRows : dailyRows));

  const result = await getBreakdown(db, 'all', '2026-01-05', '2026-01-06');
  const counts = (rows) => Object.fromEntries(rows.map((row) => [row.label, row.count]));

  assert.deepEqual(counts(result.regions), { 广东省: 2, 陕西省: 2, California: 1 });
  assert.deepEqual(counts(result.cities), { 深圳市: 1, 西安市: 2, 广州市: 1, 'San Jose': 1 });
  assert.deepEqual(counts(result.geo_locations), {
    'CN · 广东省 · 深圳市': 1,
    'CN · 陕西省 · 西安市': 2,
    'CN · 广东省 · 广州市': 1,
    'US · California · San Jose': 1,
  });
  assert.equal(result.regions.find((row) => row.label === '广东省').active, 1);
});

test('getHotSummary aggregates daily counters and version snapshots', async () => {
  const dailyRows = [
    {
      app: 'sg', devices: 2, content_checks: 5, content_updates: 1, content_failures: 0,
      shell_checks: 3, shell_installs: 1, shell_failures: 0, shell_rollbacks: 0,
      last_report_at: 2000,
    },
    {
      app: 'bible', devices: 3, content_checks: 10, content_updates: 2, content_failures: 1,
      shell_checks: 8, shell_installs: 2, shell_failures: 1, shell_rollbacks: 1,
      last_report_at: 1000,
    },
  ];
  const pendingRows = [{ app: 'bible', pending_devices: 1 }];
  const shellRows = [{ app: 'bible', shell_version: 'shell-v2', devices: 3 }];
  const contentRows = [{ app: 'bible', content_version: 'content-v9', devices: 2 }];
  const db = statsDb((sql) => {
    if (/FROM hot_update_daily/.test(sql)) return dailyRows;
    if (/hot_shell_pending = 1/.test(sql)) return pendingRows;
    if (/hot_shell_version AS shell_version/.test(sql)) return shellRows;
    if (/hot_content_version AS content_version/.test(sql)) return contentRows;
    return [];
  });

  const hot = await getHotSummary(db, { app: 'all', days: 30, today: '2026-01-10' });
  assert.equal(hot.summary.devices, 5);
  assert.equal(hot.summary.content_checks, 15);
  assert.equal(hot.summary.content_updates, 3);
  assert.equal(hot.summary.content_failures, 1);
  assert.equal(hot.summary.shell_checks, 11);
  assert.equal(hot.summary.shell_installs, 3);
  assert.equal(hot.summary.shell_failures, 1);
  assert.equal(hot.summary.shell_rollbacks, 1);
  assert.equal(hot.summary.pending_devices, 1);
  assert.equal(hot.summary.last_report_at, 2000);
  assert.deepEqual(hot.by_app.map((row) => row.app), ['bible', 'sg']);
  assert.equal(hot.by_app[0].pending_devices, 1);
  assert.deepEqual(hot.shell_versions, [{ app: 'bible', shell_version: 'shell-v2', devices: 3 }]);
  assert.deepEqual(hot.content_versions, [{ app: 'bible', content_version: 'content-v9', devices: 2 }]);
  assert.equal(db.calls.length, 4);
  assert.deepEqual(db.calls[0].args, ['2025-12-12', '2026-01-10']);

  const filteredDb = statsDb(() => []);
  await getHotSummary(filteredDb, { app: 'sg', days: 7, today: '2026-01-10' });
  assert.equal(filteredDb.calls[0].sql.includes('AND app = ?'), true);
  assert.equal(filteredDb.calls[0].args[2], 'sg');
});
