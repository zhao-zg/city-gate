// Read-only analytics queries for the admin dashboard.
// Every query is either parameterized or interpolates only an internal whitelist.

import { APPS, addDays, dayRange } from './validation.js';
import { normalizeCityLabel, normalizeRegionLabel } from './geo-names.js';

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

const SUMMARY_KEYS = [
  'total_devices',
  'today_active',
  'active_7d',
  'active_30d',
  'new_today',
  'new_7d',
  'new_30d',
  'total_active_ms',
  'total_sessions',
  'active_device_days',
];

function emptySummary() {
  const summary = {};
  for (const key of SUMMARY_KEYS) summary[key] = 0;
  return summary;
}

function aggregateSummaries(summaries, app) {
  if (app && app !== 'all') return { ...emptySummary(), ...(summaries[app] || {}) };
  const combined = emptySummary();
  for (const name of APPS) {
    const summary = summaries[name] || emptySummary();
    for (const key of SUMMARY_KEYS) combined[key] += summary[key];
  }
  return combined;
}

function withDerivedSummary(summary) {
  return {
    ...summary,
    avg_daily_active_ms: summary.active_device_days > 0
      ? Math.round(summary.total_active_ms / summary.active_device_days) : 0,
    avg_session_ms: summary.total_sessions > 0
      ? Math.round(summary.total_active_ms / summary.total_sessions) : 0,
  };
}

function compareLabel(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rollingActiveCounts(activeByDay, days, windowSize) {
  if (!days.length) return [];
  const frequencies = new Map();
  let distinct = 0;
  const addDay = (day) => {
    const ids = activeByDay.get(day);
    if (!ids) return;
    for (const id of ids) {
      const count = frequencies.get(id) || 0;
      if (count === 0) distinct += 1;
      frequencies.set(id, count + 1);
    }
  };
  const removeDay = (day) => {
    const ids = activeByDay.get(day);
    if (!ids) return;
    for (const id of ids) {
      const count = frequencies.get(id) || 0;
      if (count <= 1) {
        frequencies.delete(id);
        distinct -= 1;
      } else {
        frequencies.set(id, count - 1);
      }
    }
  };
  const start = addDays(days[0], -(windowSize - 1));
  for (let index = 0; index < windowSize - 1; index += 1) addDay(addDays(start, index));
  const counts = [];
  for (const day of days) {
    addDay(day);
    counts.push(distinct);
    removeDay(addDays(day, -(windowSize - 1)));
  }
  return counts;
}

export async function getSeries(db, app, fromDay, today) {
  const A = appClause(app);
  const days = dayRange(fromDay, today);
  if (!days.length) return [];
  const historyStart = addDays(fromDay, -29);
  const activeSql = `
    SELECT day, app, install_id, active_ms, session_count
    FROM daily_usage
    WHERE day BETWEEN ? AND ?${A.sql}
    ORDER BY day`;
  const newSql = `
    SELECT first_day AS day, COUNT(*) AS new
    FROM installations
    WHERE first_day BETWEEN ? AND ?${A.sql}
    GROUP BY first_day`;

  const [activeRows, newRows] = await Promise.all([
    queryAll(db, activeSql, [historyStart, today, ...A.binds]),
    queryAll(db, newSql, [fromDay, today, ...A.binds]),
  ]);

  const activeByDay = new Map();
  const sumsByDay = new Map();
  for (const row of activeRows) {
    let ids = activeByDay.get(row.day);
    if (!ids) {
      ids = new Set();
      activeByDay.set(row.day, ids);
    }
    ids.add(`${row.app}:${row.install_id}`);
    if (row.day < fromDay) continue;
    let sums = sumsByDay.get(row.day);
    if (!sums) {
      sums = { active_ms: 0, sessions: 0, active_days: 0 };
      sumsByDay.set(row.day, sums);
    }
    const activeMs = number(row.active_ms);
    sums.active_ms += activeMs;
    sums.sessions += number(row.session_count);
    if (activeMs > 0) sums.active_days += 1;
  }
  const newByDay = new Map(newRows.map((row) => [row.day, row]));
  const wau = rollingActiveCounts(activeByDay, days, 7);
  const mau = rollingActiveCounts(activeByDay, days, 30);

  return days.map((day, index) => {
    const sums = sumsByDay.get(day) || { active_ms: 0, sessions: 0, active_days: 0 };
    const created = newByDay.get(day) || {};
    return {
      day,
      active: activeByDay.has(day) ? activeByDay.get(day).size : 0,
      new: number(created.new),
      wau: wau[index],
      mau: mau[index],
      active_ms: sums.active_ms,
      sessions: sums.sessions,
      active_days: sums.active_days,
    };
  });
}

export async function getAppSummaries(db, fromDay, today) {
  const sevenStart = addDays(today, -6);
  const thirtyStart = addDays(today, -29);
  const activeStart = fromDay < thirtyStart ? fromDay : thirtyStart;
  const [installRows, activeRows] = await Promise.all([
    queryAll(db, `
      SELECT app,
             COUNT(*) AS total_devices,
             COALESCE(SUM(CASE WHEN first_day = ? THEN 1 ELSE 0 END), 0) AS new_today,
             COALESCE(SUM(CASE WHEN first_day BETWEEN ? AND ? THEN 1 ELSE 0 END), 0) AS new_7d,
             COALESCE(SUM(CASE WHEN first_day BETWEEN ? AND ? THEN 1 ELSE 0 END), 0) AS new_30d
      FROM installations
      GROUP BY app`, [today, sevenStart, today, thirtyStart, today]),
    queryAll(db, `
      SELECT app,
             COUNT(DISTINCT CASE WHEN day = ? THEN ${ACTIVE_ID_EXPR} END) AS today_active,
             COUNT(DISTINCT CASE WHEN day BETWEEN ? AND ? THEN ${ACTIVE_ID_EXPR} END) AS active_7d,
             COUNT(DISTINCT CASE WHEN day BETWEEN ? AND ? THEN ${ACTIVE_ID_EXPR} END) AS active_30d,
             COALESCE(SUM(CASE WHEN day BETWEEN ? AND ? THEN active_ms ELSE 0 END), 0) AS total_active_ms,
             COALESCE(SUM(CASE WHEN day BETWEEN ? AND ? THEN session_count ELSE 0 END), 0) AS total_sessions,
             COALESCE(SUM(CASE WHEN day BETWEEN ? AND ? AND active_ms > 0 THEN 1 ELSE 0 END), 0) AS active_device_days
      FROM daily_usage
      WHERE day BETWEEN ? AND ?
      GROUP BY app`,
    [today, sevenStart, today, thirtyStart, today, fromDay, today, fromDay, today, fromDay, today, activeStart, today]),
  ]);
  const summaries = {};
  for (const app of APPS) summaries[app] = emptySummary();
  for (const row of installRows) {
    const summary = summaries[row.app];
    if (!summary) continue;
    for (const key of ['total_devices', 'new_today', 'new_7d', 'new_30d']) {
      summary[key] = number(row[key]);
    }
  }
  for (const row of activeRows) {
    const summary = summaries[row.app];
    if (!summary) continue;
    for (const key of ['today_active', 'active_7d', 'active_30d', 'total_active_ms', 'total_sessions', 'active_device_days']) {
      summary[key] = number(row[key]);
    }
  }
  return summaries;
}

export async function getSummaryStat(db, app, fromDay, today) {
  return aggregateSummaries(await getAppSummaries(db, fromDay, today), app);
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

export async function getCompare(db, fromDay, today, appSummaries = null) {
  const summaries = appSummaries || await getAppSummaries(db, fromDay, today);
  return APPS.map((app) => ({
    app,
    ...withDerivedSummary(aggregateSummaries(summaries, app)),
  }));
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

function labelOrUnknown(value) {
  if (value === null || value === undefined) return '未知';
  const text = String(value);
  return text === '' ? '未知' : text;
}

function firstGeo(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text !== '' && text !== '0') return text;
  }
  return '';
}

function geoConcat(country, region, city) {
  const parts = [];
  for (const value of [country, region, city]) {
    if (value && value !== '未知' && !parts.includes(value)) parts.push(value);
  }
  return parts.length ? parts.join(' · ') : '未知';
}

function geoSourceLabel(value) {
  const text = firstGeo(value);
  if (text === 'ip2region') return 'ip2region（国内库）';
  if (text === 'cf') return 'Cloudflare 兜底';
  return text || '未知';
}

function osLabel(row) {
  const text = `${row.os_name || ''} ${row.os_version || ''}`.trim();
  return text || '未知';
}

function screenLabel(row) {
  if (row.screen_width === null || row.screen_width === undefined
    || row.screen_height === null || row.screen_height === undefined) {
    return '未知';
  }
  return `${row.screen_width}×${row.screen_height}`;
}

function platformLabel(row) {
  if (Number(row.is_native) === 1) return 'android';
  if (Number(row.is_pwa) === 1) return 'pwa';
  return 'web';
}

function proxyLabel(value) {
  if (value === null || value === undefined || value === '') return '未知';
  const numeric = Number(value);
  if (numeric === 1) return '使用代理';
  if (numeric === 0) return '未检测到代理';
  return '未知';
}

function durationBucket(durationMs) {
  if (durationMs < 60000) return 0;
  if (durationMs < 300000) return 1;
  if (durationMs < 900000) return 2;
  if (durationMs < 1800000) return 3;
  if (durationMs < 3600000) return 4;
  return 5;
}

function incrementMap(map, label, delta = 1) {
  map.set(label, (map.get(label) || 0) + delta);
}

function sortedCounts(map, limit) {
  return Array.from(map, ([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || compareLabel(a.label, b.label))
    .slice(0, limit);
}

function sortedGeoCounts(allMap, activeMap, limit) {
  return Array.from(allMap, ([label, count]) => ({
    label,
    count,
    active: activeMap.get(label) || 0,
  }))
    .sort((a, b) => b.count - a.count || compareLabel(a.label, b.label))
    .slice(0, limit);
}

export async function getBreakdown(db, app, fromDay, today) {
  const A = appClause(app);
  const [installRows, dailyRows] = await Promise.all([
    queryAll(db, `
      SELECT app, install_id, last_version, is_native, is_pwa, os_name, os_version,
             webview_version, device_manufacturer, device_model, screen_width, screen_height,
             locale, language, timezone, network, id_source, is_proxy, original_ip,
             country, region, city, geo_country, geo_region, geo_city, geo_isp, geo_source,
             client_ipv4
      FROM installations
      WHERE 1=1${A.sql}`, A.binds),
    queryAll(db, `
      SELECT app, install_id, version, platform, sessions_json
      FROM daily_usage
      WHERE day BETWEEN ? AND ?${A.sql}`, [fromDay, today, ...A.binds]),
  ]);

  const versionAll = new Map();
  const platformAll = new Map();
  const osVersions = new Map();
  const webviewVersions = new Map();
  const manufacturers = new Map();
  const models = new Map();
  const screens = new Map();
  const locales = new Map();
  const languages = new Map();
  const timezones = new Map();
  const networks = new Map();
  const idSources = new Map();
  const proxy = new Map();
  const originalIps = new Map();
  const clientIpv4s = new Map();
  const countries = new Map();
  const regions = new Map();
  const cities = new Map();
  const geoLocations = new Map();
  const geoSources = new Map();
  const activeCountries = new Map();
  const activeRegions = new Map();
  const activeCities = new Map();
  const activeGeoLocations = new Map();
  const activePlatforms = new Map();
  const activeIds = new Set();
  const activeVersions = new Map();

  for (const row of dailyRows) {
    const id = `${row.app}:${row.install_id}`;
    activeIds.add(id);
    const version = labelOrUnknown(row.version);
    const platform = labelOrUnknown(row.platform);
    const key = `${version}\u0000${platform}`;
    let entry = activeVersions.get(key);
    if (!entry) {
      entry = { version, platform, ids: new Set() };
      activeVersions.set(key, entry);
    }
    entry.ids.add(id);
  }

  const sessionTotals = { sessions: 0, total_ms: 0, background_sessions: 0, background_ms: 0 };
  const bucketCounts = [0, 0, 0, 0, 0, 0];
  const bucketTotals = [0, 0, 0, 0, 0, 0];
  for (const row of dailyRows) {
    if (!row.sessions_json) continue;
    let sessions;
    try {
      sessions = JSON.parse(row.sessions_json);
    } catch {
      sessions = null;
    }
    if (!Array.isArray(sessions)) continue;
    for (const session of sessions) {
      if (!session || typeof session !== 'object') continue;
      const duration = number(session.duration_ms);
      const background = number(session.background_ms);
      sessionTotals.sessions += 1;
      sessionTotals.total_ms += duration;
      if (background > 0) {
        sessionTotals.background_sessions += 1;
        sessionTotals.background_ms += background;
      }
      const bucket = durationBucket(duration);
      bucketCounts[bucket] += 1;
      bucketTotals[bucket] += duration;
    }
  }

  for (const row of installRows) {
    const active = activeIds.has(`${row.app}:${row.install_id}`);
    const platform = platformLabel(row);
    incrementMap(platformAll, platform);
    if (active) incrementMap(activePlatforms, platform);
    incrementMap(versionAll, labelOrUnknown(row.last_version));
    incrementMap(osVersions, osLabel(row));
    incrementMap(webviewVersions, labelOrUnknown(row.webview_version));
    incrementMap(manufacturers, labelOrUnknown(row.device_manufacturer));
    incrementMap(models, labelOrUnknown(row.device_model));
    incrementMap(screens, screenLabel(row));
    incrementMap(locales, labelOrUnknown(row.locale));
    incrementMap(languages, labelOrUnknown(row.language));
    incrementMap(timezones, labelOrUnknown(row.timezone));
    incrementMap(networks, labelOrUnknown(row.network));
    incrementMap(idSources, labelOrUnknown(row.id_source));
    incrementMap(proxy, proxyLabel(row.is_proxy));
    incrementMap(originalIps, labelOrUnknown(row.original_ip));
    incrementMap(clientIpv4s, labelOrUnknown(row.client_ipv4));

    const country = labelOrUnknown(firstGeo(row.geo_country, row.country));
    const regionRaw = firstGeo(row.geo_region, row.region);
    const cityRaw = firstGeo(row.geo_city, row.city);
    // Merge Chinese (ip2region) and English (Cloudflare) labels into one
    // canonical display name so the same place is never counted twice.
    const region = labelOrUnknown(normalizeRegionLabel(regionRaw));
    const city = labelOrUnknown(normalizeCityLabel(regionRaw, cityRaw));
    const location = geoConcat(country, region, city);
    incrementMap(geoLocations, location);
    if (active) incrementMap(activeGeoLocations, location);
    incrementMap(geoSources, geoSourceLabel(row.geo_source));
    incrementMap(countries, country);
    if (active) incrementMap(activeCountries, country);
    incrementMap(regions, region);
    if (active) incrementMap(activeRegions, region);
    incrementMap(cities, city);
    if (active) incrementMap(activeCities, city);
  }

  const versionActiveRows = Array.from(activeVersions.values(), (entry) => ({
    version: entry.version,
    platform: entry.platform,
    active: entry.ids.size,
  }))
    .sort((a, b) => b.active - a.active
      || compareLabel(a.version, b.version)
      || compareLabel(a.platform, b.platform))
    .slice(0, 30);
  const sessionStats = {
    stats: {
      sessions: sessionTotals.sessions,
      total_ms: sessionTotals.total_ms,
      avg_ms: sessionTotals.sessions > 0
        ? Math.round(sessionTotals.total_ms / sessionTotals.sessions) : 0,
      background_sessions: sessionTotals.background_sessions,
      background_ms: sessionTotals.background_ms,
    },
    buckets: SESSION_DURATION_LABELS.map((label, index) => ({
      label,
      count: bucketCounts[index],
      total_ms: bucketTotals[index],
    })).filter((bucket) => bucket.count > 0),
  };

  return {
    versions_all: sortedCounts(versionAll, 30),
    versions_active: versionActiveRows,
    platforms: sortedCounts(platformAll, 10),
    platforms_active: sortedCounts(activePlatforms, 10),
    os_versions: sortedCounts(osVersions, 20),
    webview_versions: sortedCounts(webviewVersions, 20),
    manufacturers: sortedCounts(manufacturers, 20),
    models: sortedCounts(models, 20),
    screens: sortedCounts(screens, 20),
    locales: sortedCounts(locales, 20),
    languages: sortedCounts(languages, 20),
    timezones: sortedCounts(timezones, 20),
    networks: sortedCounts(networks, 20),
    id_sources: sortedCounts(idSources, 10),
    proxy: sortedCounts(proxy, 10),
    original_ips: sortedCounts(originalIps, 20),
    client_ipv4s: sortedCounts(clientIpv4s, 20),
    session_stats: sessionStats.stats,
    session_durations: sessionStats.buckets,
    countries: sortedGeoCounts(countries, activeCountries, 20),
    regions: sortedGeoCounts(regions, activeRegions, 20),
    cities: sortedGeoCounts(cities, activeCities, 20),
    geo_locations: sortedGeoCounts(geoLocations, activeGeoLocations, 20),
    geo_sources: sortedCounts(geoSources, 10),
  };
}

export async function getOverview(db, { app, days, today, offsetHours }) {
  const fromDay = addDays(today, -(days - 1));
  const [series, summaries, retention, timeDistribution, lastReport, durationCutoff, hot] =
    await Promise.all([
      getSeries(db, app, fromDay, today),
      getAppSummaries(db, fromDay, today),
      getRetention(db, app, fromDay, today, true),
      getTimeDistribution(db, app, fromDay, today, offsetHours),
      getLastReport(db, app),
      getDurationCutoff(db, app, today),
      getHotSummary(db, { app, days, today }),
    ]);

  const summary = aggregateSummaries(summaries, app);
  const compare = APPS.map((name) => ({
    app: name,
    ...withDerivedSummary(aggregateSummaries(summaries, name)),
  }));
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
    retention_cohorts: retention.cohorts,
    duration_cutoff_day: durationCutoff,
    last_report_at: lastReport,
    hot,
  };
}

const HOT_SUMMARY_KEYS = [
  'devices',
  'content_checks',
  'content_updates',
  'content_failures',
  'shell_checks',
  'shell_installs',
  'shell_failures',
  'shell_rollbacks',
  'pending_devices',
];

function emptyHotSummary() {
  const summary = {};
  for (const key of HOT_SUMMARY_KEYS) summary[key] = 0;
  summary.last_report_at = 0;
  return summary;
}

/**
 * 热更新观测汇总：按日统计各安装的热更检查/安装/回退/失败计数，
 * 以及各端当前壳版本、内容版本、待确认升级与存储占用（来自 installations 最新快照）。
 */
export async function getHotSummary(db, { app, days, today }) {
  const fromDay = addDays(today, -(days - 1));
  const A = appClause(app);
  const [dailyRows, pendingRows, shellRows, contentRows] = await Promise.all([
    queryAll(db, `
      SELECT app,
        COUNT(DISTINCT install_id) AS devices,
        SUM(content_checks) AS content_checks,
        SUM(content_updates) AS content_updates,
        SUM(content_failures) AS content_failures,
        SUM(shell_checks) AS shell_checks,
        SUM(shell_installs) AS shell_installs,
        SUM(shell_failures) AS shell_failures,
        SUM(shell_rollbacks) AS shell_rollbacks,
        MAX(last_report_at) AS last_report_at
      FROM hot_update_daily
      WHERE day BETWEEN ? AND ?${A.sql}
      GROUP BY app`, [fromDay, today, ...A.binds]),
    queryAll(db, `
      SELECT app, COUNT(*) AS pending_devices
      FROM installations
      WHERE hot_shell_pending = 1${A.sql}
      GROUP BY app`, A.binds),
    queryAll(db, `
      SELECT app, hot_shell_version AS shell_version, COUNT(*) AS devices
      FROM installations
      WHERE hot_shell_version <> ''${A.sql}
      GROUP BY app, hot_shell_version
      ORDER BY devices DESC, app ASC
      LIMIT 30`, A.binds),
    queryAll(db, `
      SELECT app, hot_content_version AS content_version, COUNT(*) AS devices
      FROM installations
      WHERE hot_content_version <> ''${A.sql}
      GROUP BY app, hot_content_version
      ORDER BY devices DESC, app ASC
      LIMIT 30`, A.binds),
  ]);

  const summary = emptyHotSummary();
  const byApp = new Map();
  for (const row of dailyRows) {
    const item = { app: row.app, ...emptyHotSummary() };
    for (const key of HOT_SUMMARY_KEYS) {
      item[key] = number(row[key]);
    }
    item.last_report_at = number(row.last_report_at);
    byApp.set(row.app, item);
    summary.devices += item.devices;
    for (const key of HOT_SUMMARY_KEYS) {
      if (key !== 'devices') summary[key] += item[key];
    }
    if (item.last_report_at > summary.last_report_at) summary.last_report_at = item.last_report_at;
  }
  for (const row of pendingRows) {
    const item = byApp.get(row.app) || { app: row.app, ...emptyHotSummary() };
    item.pending_devices = number(row.pending_devices);
    byApp.set(row.app, item);
    summary.pending_devices += item.pending_devices;
  }
  const order = new Map(APPS.map((name, index) => [name, index]));
  const byAppRows = Array.from(byApp.values()).sort((a, b) =>
    (order.get(a.app) ?? 99) - (order.get(b.app) ?? 99) || compareLabel(a.app, b.app));

  return {
    summary,
    by_app: byAppRows,
    shell_versions: shellRows.map((row) => ({
      app: row.app,
      shell_version: row.shell_version,
      devices: number(row.devices),
    })),
    content_versions: contentRows.map((row) => ({
      app: row.app,
      content_version: row.content_version,
      devices: number(row.devices),
    })),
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
