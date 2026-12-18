// Read-only analytics queries for the admin dashboard.
// Every query is either parameterized or interpolates only an internal whitelist.

import { APPS, addDays, dayRange } from './validation.js';

const ACTIVE_ID_EXPR = "app || ':' || install_id";

function appClause(app, alias = '') {
  if (!app || app === 'all') return { sql: '', binds: [] };
  const column = alias ? `${alias}.app` : 'app';
  return { sql: ` AND ${column} = ?`, binds: [app] };
}

function rowsOf(result) {
  if (!result) return [];
  if (Array.isArray(result)) return result;
  if (Array.isArray(result.results)) return result.results;
  return [];
}

async function queryAll(db, sql, binds = []) {
  const statement = db.prepare(sql);
  const result = binds.length ? await statement.bind(...binds).all() : await statement.all();
  return rowsOf(result);
}

function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function nullableRate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

export async function getSeries(db, app, fromDay, today) {
  const A = appClause(app);
  const activeSql = `
    SELECT day,
           COUNT(DISTINCT ${ACTIVE_ID_EXPR}) AS active,
           COALESCE(SUM(active_ms), 0) AS active_ms,
           COALESCE(SUM(session_count), 0) AS sessions,
           COALESCE(SUM(CASE WHEN active_ms > 0 THEN 1 ELSE 0 END), 0) AS active_days
    FROM daily_usage
    WHERE day BETWEEN ? AND ?${A.sql}
    GROUP BY day`;
  const newSql = `
    SELECT first_day AS day, COUNT(*) AS new
    FROM installations
    WHERE first_day BETWEEN ? AND ?${A.sql}
    GROUP BY first_day`;
  const U = appClause(app, 'u');
  const rollingSql = `
    WITH RECURSIVE dates(day) AS (
      SELECT ?
      UNION ALL
      SELECT date(day, '+1 day') FROM dates WHERE day < ?
    )
    SELECT d.day AS day,
           (SELECT COUNT(DISTINCT u.app || ':' || u.install_id)
              FROM daily_usage u
              WHERE u.day BETWEEN date(d.day, '-6 day') AND d.day${U.sql}) AS wau,
           (SELECT COUNT(DISTINCT u.app || ':' || u.install_id)
              FROM daily_usage u
              WHERE u.day BETWEEN date(d.day, '-29 day') AND d.day${U.sql}) AS mau
    FROM dates d
    WHERE d.day >= ?
    ORDER BY d.day`;

  const [activeRows, newRows, rollingRows] = await Promise.all([
    queryAll(db, activeSql, [fromDay, today, ...A.binds]),
    queryAll(db, newSql, [fromDay, today, ...A.binds]),
    queryAll(db, rollingSql, [addDays(fromDay, -29), today, ...U.binds, ...U.binds, fromDay]),
  ]);

  const activeByDay = new Map(activeRows.map((row) => [row.day, row]));
  const newByDay = new Map(newRows.map((row) => [row.day, row]));
  const rollingByDay = new Map(rollingRows.map((row) => [row.day, row]));

  return dayRange(fromDay, today).map((day) => {
    const active = activeByDay.get(day) || {};
    const created = newByDay.get(day) || {};
    const rolling = rollingByDay.get(day) || {};
    return {
      day,
      active: number(active.active),
      new: number(created.new),
      wau: number(rolling.wau),
      mau: number(rolling.mau),
      active_ms: number(active.active_ms),
      sessions: number(active.sessions),
      active_days: number(active.active_days),
    };
  });
}

export async function getSummaryStat(db, app, fromDay, today) {
  const A = appClause(app);
  const parts = [];
  const binds = [];
  const add = (alias, body, params) => {
    parts.push(`(${body}${A.sql}) AS ${alias}`);
    binds.push(...params, ...A.binds);
  };

  add('total_devices', 'SELECT COUNT(*) FROM installations WHERE 1=1', []);
  add('today_active', `SELECT COUNT(DISTINCT ${ACTIVE_ID_EXPR}) FROM daily_usage WHERE day = ?`, [today]);
  add('active_7d', `SELECT COUNT(DISTINCT ${ACTIVE_ID_EXPR}) FROM daily_usage WHERE day BETWEEN ? AND ?`,
    [addDays(today, -6), today]);
  add('active_30d', `SELECT COUNT(DISTINCT ${ACTIVE_ID_EXPR}) FROM daily_usage WHERE day BETWEEN ? AND ?`,
    [addDays(today, -29), today]);
  add('new_today', 'SELECT COUNT(*) FROM installations WHERE first_day = ?', [today]);
  add('new_7d', 'SELECT COUNT(*) FROM installations WHERE first_day BETWEEN ? AND ?',
    [addDays(today, -6), today]);
  add('new_30d', 'SELECT COUNT(*) FROM installations WHERE first_day BETWEEN ? AND ?',
    [addDays(today, -29), today]);
  add('total_active_ms', 'SELECT COALESCE(SUM(active_ms), 0) FROM daily_usage WHERE day BETWEEN ? AND ?',
    [fromDay, today]);
  add('total_sessions', 'SELECT COALESCE(SUM(session_count), 0) FROM daily_usage WHERE day BETWEEN ? AND ?',
    [fromDay, today]);
  add('active_device_days', 'SELECT COALESCE(SUM(CASE WHEN active_ms > 0 THEN 1 ELSE 0 END), 0) FROM daily_usage WHERE day BETWEEN ? AND ?',
    [fromDay, today]);

  const result = await queryAll(db, `SELECT ${parts.join(', ')}`, binds);
  const row = result[0] || {};
  const summary = {};
  for (const key of ['total_devices', 'today_active', 'active_7d', 'active_30d', 'new_today',
    'new_7d', 'new_30d', 'total_active_ms', 'total_sessions', 'active_device_days']) {
    summary[key] = number(row[key]);
  }
  return summary;
}

async function getLastReport(db, app) {
  const A = appClause(app);
  const rows = await queryAll(db, `SELECT MAX(last_seen) AS ts FROM installations WHERE 1=1${A.sql}`, A.binds);
  return rows[0] && rows[0].ts !== null && rows[0].ts !== undefined ? number(rows[0].ts) : null;
}

async function getDurationCutoff(db, app, today) {
  const A = appClause(app);
  const rows = await queryAll(db,
    `SELECT MAX(day) AS day FROM daily_usage WHERE active_ms > 0 AND day <= ?${A.sql}`,
    [today, ...A.binds]);
  return rows[0] ? rows[0].day || null : null;
}

export async function getRetention(db, app, fromDay, today, withCohorts = false) {
  const Ai = appClause(app, 'i');
  const summary = {};
  for (const offset of [1, 7, 30]) {
    const cutoff = addDays(today, -offset);
    const sql = `
      SELECT COUNT(*) AS cohort_size,
             COALESCE(SUM(CASE WHEN EXISTS (
               SELECT 1 FROM daily_usage u
               WHERE u.app = i.app AND u.install_id = i.install_id
                 AND u.day = date(i.first_day, ?)
             ) THEN 1 ELSE 0 END), 0) AS retained
      FROM installations i
      WHERE i.first_day <= ?${Ai.sql}`;
    const rows = await queryAll(db, sql, [`+${offset} day`, cutoff, ...Ai.binds]);
    const row = rows[0] || {};
    const cohortSize = number(row.cohort_size);
    const retained = number(row.retained);
    summary[`d${offset}`] = {
      cohort_size: cohortSize,
      retained,
      rate: nullableRate(retained, cohortSize),
      cutoff_day: cutoff,
    };
  }

  let cohorts = [];
  if (withCohorts) {
    const sql = `
      SELECT i.first_day AS cohort_day,
             COUNT(*) AS size,
             COALESCE(SUM(CASE WHEN EXISTS (
               SELECT 1 FROM daily_usage u
               WHERE u.app = i.app AND u.install_id = i.install_id
                 AND u.day = date(i.first_day, '+1 day')
             ) THEN 1 ELSE 0 END), 0) AS d1,
             COALESCE(SUM(CASE WHEN EXISTS (
               SELECT 1 FROM daily_usage u
               WHERE u.app = i.app AND u.install_id = i.install_id
                 AND u.day = date(i.first_day, '+7 day')
             ) THEN 1 ELSE 0 END), 0) AS d7,
             COALESCE(SUM(CASE WHEN EXISTS (
               SELECT 1 FROM daily_usage u
               WHERE u.app = i.app AND u.install_id = i.install_id
                 AND u.day = date(i.first_day, '+30 day')
             ) THEN 1 ELSE 0 END), 0) AS d30
      FROM installations i
      WHERE i.first_day BETWEEN ? AND ?${Ai.sql}
      GROUP BY i.first_day
      ORDER BY i.first_day DESC
      LIMIT 30`;
    const rows = await queryAll(db, sql, [fromDay, today, ...Ai.binds]);
    const cutoff1 = addDays(today, -1);
    const cutoff7 = addDays(today, -7);
    const cutoff30 = addDays(today, -30);
    cohorts = rows.map((row) => ({
      cohort_day: row.cohort_day,
      size: number(row.size),
      d1: number(row.d1),
      d7: number(row.d7),
      d30: number(row.d30),
      eligible: {
        d1: cutoff1 >= row.cohort_day,
        d7: cutoff7 >= row.cohort_day,
        d30: cutoff30 >= row.cohort_day,
      },
    }));
  }

  return { summary, cohorts };
}

export async function getTimeDistribution(db, app, fromDay, today, offsetHours) {
  const A = appClause(app);
  const modifier = `${offsetHours >= 0 ? '+' : ''}${offsetHours} hours`;
  const hoursSql = `
    SELECT CAST(strftime('%H', first_seen / 1000, 'unixepoch', ?) AS INTEGER) AS hour,
           COUNT(*) AS count
    FROM installations
    WHERE first_day BETWEEN ? AND ?${A.sql}
    GROUP BY 1 ORDER BY 1`;
  const weekdaysSql = `
    SELECT CAST(strftime('%w', first_seen / 1000, 'unixepoch', ?) AS INTEGER) AS weekday,
           COUNT(*) AS count
    FROM installations
    WHERE first_day BETWEEN ? AND ?${A.sql}
    GROUP BY 1 ORDER BY 1`;
  const [hoursRows, weekdayRows] = await Promise.all([
    queryAll(db, hoursSql, [modifier, fromDay, today, ...A.binds]),
    queryAll(db, weekdaysSql, [modifier, fromDay, today, ...A.binds]),
  ]);
  return {
    hours: hoursRows.map((row) => ({ hour: number(row.hour), count: number(row.count) })),
    weekdays: weekdayRows.map((row) => ({ weekday: number(row.weekday), count: number(row.count) })),
  };
}

export async function getCompare(db, fromDay, today) {
  const summaries = await Promise.all(APPS.map((app) => getSummaryStat(db, app, fromDay, today)));
  return APPS.map((app, index) => {
    const s = summaries[index];
    return {
      app,
      total_devices: s.total_devices,
      today_active: s.today_active,
      active_7d: s.active_7d,
      active_30d: s.active_30d,
      new_today: s.new_today,
      new_7d: s.new_7d,
      new_30d: s.new_30d,
      total_active_ms: s.total_active_ms,
      total_sessions: s.total_sessions,
      active_device_days: s.active_device_days,
      avg_daily_active_ms: s.active_device_days > 0 ? Math.round(s.total_active_ms / s.active_device_days) : 0,
      avg_session_ms: s.total_sessions > 0 ? Math.round(s.total_active_ms / s.total_sessions) : 0,
    };
  });
}

async function groupCount(db, app, expression, limit = 20) {
  const A = appClause(app);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const sql = `
    SELECT ${expression} AS label, COUNT(*) AS count
    FROM installations
    WHERE 1=1${A.sql}
    GROUP BY ${expression}
    ORDER BY count DESC, label ASC
    LIMIT ${safeLimit}`;
  const rows = await queryAll(db, sql, A.binds);
  return rows.map((row) => ({ label: row.label === null || row.label === undefined ? '' : row.label, count: number(row.count) }));
}

async function geoCount(db, app, field, fromDay, today) {
  if (!['country', 'region', 'city'].includes(field)) throw new Error('invalid geo field');
  const A = appClause(app);
  const Ai = appClause(app, 'i');
  const labelExpr = `COALESCE(NULLIF(i.${field}, ''), '未知')`;
  const sql = `
    WITH active AS (
      SELECT DISTINCT app, install_id
      FROM daily_usage
      WHERE day BETWEEN ? AND ?${A.sql}
    )
    SELECT ${labelExpr} AS label,
           COUNT(*) AS count,
           COALESCE(SUM(CASE WHEN a.install_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS active
    FROM installations i
    LEFT JOIN active a ON a.app = i.app AND a.install_id = i.install_id
    WHERE 1=1${Ai.sql}
    GROUP BY ${labelExpr}
    ORDER BY count DESC, label ASC
    LIMIT 20`;
  const rows = await queryAll(db, sql, [fromDay, today, ...A.binds, ...Ai.binds]);
  return rows.map((row) => ({
    label: row.label === null || row.label === undefined ? '' : row.label,
    count: number(row.count),
    active: number(row.active),
  }));
}

const SESSION_DURATION_LABELS = [
  '<1 分钟',
  '1–5 分钟',
  '5–15 分钟',
  '15–30 分钟',
  '30–60 分钟',
  '1 小时以上',
];

async function getSessionStats(db, app, fromDay, today) {
  const Au = appClause(app, 'u');
  const sessionsJson = "json_each(CASE WHEN json_valid(u.sessions_json) THEN u.sessions_json ELSE '[]' END)";
  const totalsSql = `
    SELECT COUNT(*) AS sessions,
           COALESCE(SUM(CAST(json_extract(s.value, '$.duration_ms') AS INTEGER)), 0) AS total_ms,
           COALESCE(SUM(CASE WHEN CAST(json_extract(s.value, '$.background_ms') AS INTEGER) > 0
             THEN 1 ELSE 0 END), 0) AS background_sessions,
           COALESCE(SUM(CAST(json_extract(s.value, '$.background_ms') AS INTEGER)), 0) AS background_ms
    FROM daily_usage u, ${sessionsJson} s
    WHERE u.day BETWEEN ? AND ?${Au.sql}`;
  const bucketSql = `
    SELECT CASE
             WHEN CAST(json_extract(s.value, '$.duration_ms') AS INTEGER) < 60000 THEN 0
             WHEN CAST(json_extract(s.value, '$.duration_ms') AS INTEGER) < 300000 THEN 1
             WHEN CAST(json_extract(s.value, '$.duration_ms') AS INTEGER) < 900000 THEN 2
             WHEN CAST(json_extract(s.value, '$.duration_ms') AS INTEGER) < 1800000 THEN 3
             WHEN CAST(json_extract(s.value, '$.duration_ms') AS INTEGER) < 3600000 THEN 4
             ELSE 5
           END AS bucket,
           COUNT(*) AS count,
           COALESCE(SUM(CAST(json_extract(s.value, '$.duration_ms') AS INTEGER)), 0) AS total_ms
    FROM daily_usage u, ${sessionsJson} s
    WHERE u.day BETWEEN ? AND ?${Au.sql}
    GROUP BY bucket
    ORDER BY bucket`;
  const params = [fromDay, today, ...Au.binds];
  const [totalRows, bucketRows] = await Promise.all([
    queryAll(db, totalsSql, params),
    queryAll(db, bucketSql, params),
  ]);
  const row = totalRows[0] || {};
  const sessions = number(row.sessions);
  return {
    stats: {
      sessions,
      total_ms: number(row.total_ms),
      avg_ms: sessions > 0 ? Math.round(number(row.total_ms) / sessions) : 0,
      background_sessions: number(row.background_sessions),
      background_ms: number(row.background_ms),
    },
    buckets: bucketRows.map((bucket) => ({
      label: SESSION_DURATION_LABELS[number(bucket.bucket)] || '未知',
      count: number(bucket.count),
      total_ms: number(bucket.total_ms),
    })),
  };
}

export async function getBreakdown(db, app, fromDay, today) {
  const A = appClause(app);
  const Ai = appClause(app, 'i');
  const activeVersionSql = `
    SELECT COALESCE(NULLIF(version, ''), '未知') AS version,
           COALESCE(NULLIF(platform, ''), '未知') AS platform,
           COUNT(DISTINCT ${ACTIVE_ID_EXPR}) AS active
    FROM daily_usage
    WHERE day BETWEEN ? AND ?${A.sql}
    GROUP BY version, platform
    ORDER BY active DESC
    LIMIT 30`;
  const activePlatformSql = `
    SELECT CASE WHEN i.is_native = 1 THEN 'android' WHEN i.is_pwa = 1 THEN 'pwa' ELSE 'web' END AS label,
           COUNT(*) AS count
    FROM installations i
    WHERE EXISTS (
      SELECT 1 FROM daily_usage u
      WHERE u.app = i.app AND u.install_id = i.install_id AND u.day BETWEEN ? AND ?${A.sql}
    )${Ai.sql}
    GROUP BY label
    ORDER BY count DESC`;
  const activeVersion = queryAll(db, activeVersionSql, [fromDay, today, ...A.binds]);
  const activePlatforms = queryAll(db, activePlatformSql,
    [fromDay, today, ...A.binds, ...Ai.binds]);

  const osExpr = `CASE WHEN TRIM(COALESCE(os_name, '') || ' ' || COALESCE(os_version, '')) = ''
      THEN '未知' ELSE TRIM(COALESCE(os_name, '') || ' ' || COALESCE(os_version, '')) END`;
  const screenExpr = `CASE WHEN screen_width IS NULL OR screen_height IS NULL THEN '未知'
      ELSE screen_width || '×' || screen_height END`;

  const [
    versionRows, platformRows,
    osVersions, webviews, manufacturers, models, screens, locales, languages, timezones, networks, idSources,
    proxyRows, originalIps,
    sessionStats,
    countries, regions, cities,
  ] = await Promise.all([
    groupCount(db, app, "COALESCE(NULLIF(last_version, ''), '未知')", 30),
    groupCount(db, app, "CASE WHEN is_native = 1 THEN 'android' WHEN is_pwa = 1 THEN 'pwa' ELSE 'web' END", 10),
    groupCount(db, app, osExpr, 20),
    groupCount(db, app, "COALESCE(NULLIF(webview_version, ''), '未知')", 20),
    groupCount(db, app, "COALESCE(NULLIF(device_manufacturer, ''), '未知')", 20),
    groupCount(db, app, "COALESCE(NULLIF(device_model, ''), '未知')", 20),
    groupCount(db, app, screenExpr, 20),
    groupCount(db, app, "COALESCE(NULLIF(locale, ''), '未知')", 20),
    groupCount(db, app, "COALESCE(NULLIF(language, ''), '未知')", 20),
    groupCount(db, app, "COALESCE(NULLIF(timezone, ''), '未知')", 20),
    groupCount(db, app, "COALESCE(NULLIF(network, ''), '未知')", 20),
    groupCount(db, app, "COALESCE(NULLIF(id_source, ''), '未知')", 10),
    groupCount(db, app, "CASE WHEN is_proxy = 1 THEN '使用代理' WHEN is_proxy = 0 THEN '未检测到代理' ELSE '未知' END", 10),
    groupCount(db, app, "COALESCE(NULLIF(original_ip, ''), '未知')", 20),
    getSessionStats(db, app, fromDay, today),
    geoCount(db, app, 'country', fromDay, today),
    geoCount(db, app, 'region', fromDay, today),
    geoCount(db, app, 'city', fromDay, today),
  ]);

  const [versionActiveRows, activePlatformRows] = await Promise.all([activeVersion, activePlatforms]);

  return {
    versions_all: versionRows,
    versions_active: versionActiveRows.map((row) => ({
      version: row.version,
      platform: row.platform,
      active: number(row.active),
    })),
    platforms: platformRows,
    platforms_active: activePlatformRows.map((row) => ({ label: row.label, count: number(row.count) })),
    os_versions: osVersions,
    webview_versions: webviews,
    manufacturers,
    models,
    screens,
    locales,
    languages,
    timezones,
    networks,
    id_sources: idSources,
    proxy: proxyRows,
    original_ips: originalIps,
    session_stats: sessionStats.stats,
    session_durations: sessionStats.buckets,
    countries,
    regions,
    cities,
  };
}

export async function getOverview(db, { app, days, today, offsetHours }) {
  const fromDay = addDays(today, -(days - 1));
  const [series, summary, retention, timeDistribution, compare, lastReport, durationCutoff] =
    await Promise.all([
      getSeries(db, app, fromDay, today),
      getSummaryStat(db, app, fromDay, today),
      getRetention(db, app, fromDay, today, false),
      getTimeDistribution(db, app, fromDay, today, offsetHours),
      getCompare(db, fromDay, today),
      getLastReport(db, app),
      getDurationCutoff(db, app, today),
    ]);

  const total = summary.total_devices;
  const cards = {
    total_devices: total,
    today_active: summary.today_active,
    active_7d: summary.active_7d,
    active_30d: summary.active_30d,
    new_today: summary.new_today,
    new_7d: summary.new_7d,
    new_30d: summary.new_30d,
    active_rate_today: nullableRate(summary.today_active, total),
    active_rate_7d: nullableRate(summary.active_7d, total),
    active_rate_30d: nullableRate(summary.active_30d, total),
    silent_30d_rate: total > 0 ? (total - summary.active_30d) / total : null,
    total_active_ms: summary.total_active_ms,
    total_sessions: summary.total_sessions,
    active_device_days: summary.active_device_days,
    avg_daily_active_ms: summary.active_device_days > 0
      ? Math.round(summary.total_active_ms / summary.active_device_days) : 0,
    avg_session_ms: summary.total_sessions > 0
      ? Math.round(summary.total_active_ms / summary.total_sessions) : 0,
    retention: retention.summary,
  };

  return {
    filters: { app, days, today, from_day: fromDay },
    generated_at: Date.now(),
    cards,
    series,
    hours: timeDistribution.hours,
    weekdays: timeDistribution.weekdays,
    compare,
    duration_cutoff_day: durationCutoff,
    last_report_at: lastReport,
  };
}

export async function getRetentionPayload(db, { app, days, today }) {
  const fromDay = addDays(today, -(days - 1));
  const retention = await getRetention(db, app, fromDay, today, true);
  return {
    filters: { app, days, today, from_day: fromDay },
    summary: retention.summary,
    cohorts: retention.cohorts,
  };
}

export async function buildCsv(db, { app, days, today }) {
  const fromDay = addDays(today, -(days - 1));
  const series = await getSeries(db, app, fromDay, today);
  const lines = ['日期,活跃设备,新增设备,活跃设备日,总使用时长(ms),总使用时长(分钟),会话数'];
  for (const row of series) {
    lines.push([
      row.day,
      row.active,
      row.new,
      row.active_days,
      row.active_ms,
      (row.active_ms / 60000).toFixed(2),
      row.sessions,
    ].join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
