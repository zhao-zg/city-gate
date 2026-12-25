// Validation and time helpers shared by the Worker and its unit tests.
// This module intentionally has no Workers-specific imports so it can run in Node too.

export const MAX_BODY_BYTES = 131072;
export const APPS = ['bible', 'cx', 'books', 'sg'];
export const ID_SOURCES = ['android_id', 'uuid'];
export const PLATFORMS = ['android', 'ios', 'web'];
export const MAX_USAGE_DAYS = 60;
export const MAX_ACTIVE_MS_PER_DAY = 86400000;
export const MAX_SESSIONS_PER_DAY = 1000;
export const MAX_HOT_COUNTER = 10000000;
export const MAX_HOT_STORAGE_BYTES = 10 * 1024 * 1024 * 1024;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const INSTALL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Normalize a client-reported IPv4 hint. Only public IPv4 addresses are kept;
 * anything else (private, loopback, IPv6, malformed) becomes ''. The value is
 * untrusted input and may be discarded without rejecting the report.
 */
export function normalizeClientIpv4(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!IPV4_RE.test(text)) return '';
  const [a, b, c] = text.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127 || a >= 224) return '';
  if (a === 100 && b >= 64 && b <= 127) return '';
  if (a === 169 && b === 254) return '';
  if (a === 172 && b >= 16 && b <= 31) return '';
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return '';
  if (a === 192 && b === 88 && c === 99) return '';
  if (a === 192 && b === 168) return '';
  if (a === 198 && (b === 18 || b === 19)) return '';
  if (a === 198 && b === 51 && c === 100) return '';
  if (a === 203 && b === 0 && c === 113) return '';
  return text;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function parseOffset(value, fallback = 8) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < -12 || number > 14) return fallback;
  return number;
}

/** Format an epoch-ms timestamp as YYYY-MM-DD in the configured statistical timezone. */
export function dayKey(ts, offsetHours) {
  const ms = Number(ts);
  if (!Number.isFinite(ms)) return '';
  const shifted = new Date(ms + numberOr(offsetHours, 8) * 3600000);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

export function isValidDayKey(day) {
  if (typeof day !== 'string' || !DAY_RE.test(day)) return false;
  const [year, month, date] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, date));
  return dt.getUTCFullYear() === year
    && dt.getUTCMonth() === month - 1
    && dt.getUTCDate() === date;
}

/** Add whole days to a YYYY-MM-DD key. Returns '' for an invalid input key. */
export function addDays(day, delta) {
  if (!isValidDayKey(day)) return '';
  const [year, month, date] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, date + Number(delta)));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

/** Inclusive list of day keys, oldest first. */
export function dayRange(fromDay, toDay) {
  if (!isValidDayKey(fromDay) || !isValidDayKey(toDay) || fromDay > toDay) return [];
  const out = [];
  let cursor = fromDay;
  for (let guard = 0; guard < 366; guard++) {
    out.push(cursor);
    if (cursor === toDay) break;
    cursor = addDays(cursor, 1);
  }
  return out;
}

export function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.slice(0, maxLength);
}

function numberOr(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizedScreen(value) {
  if (!plainObject(value)) return { width: null, height: null, dpr: null };
  const width = finiteNumber(value.width);
  const height = finiteNumber(value.height);
  const dpr = finiteNumber(value.dpr);
  return {
    width: width !== null && Number.isInteger(width) && width >= 1 && width <= 10000 ? width : null,
    height: height !== null && Number.isInteger(height) && height >= 1 && height <= 10000 ? height : null,
    dpr: dpr !== null && dpr >= 0.1 && dpr <= 10 ? Math.round(dpr * 1000) / 1000 : null,
  };
}

function mergeSessionLists(a, b) {
  const byStart = new Map();
  for (const session of [...a, ...b]) {
    const previous = byStart.get(session.started_at);
    if (!previous
        || session.ended_at > previous.ended_at
        || (session.ended_at === previous.ended_at && session.duration_ms > previous.duration_ms)) {
      byStart.set(session.started_at, session);
    }
  }
  return Array.from(byStart.values())
    .sort((x, y) => x.started_at - y.started_at || x.ended_at - y.ended_at)
    .slice(-MAX_SESSIONS_PER_DAY);
}

function hotCounter(value, max) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(max, Math.floor(value));
}

/**
 * Validate the hot-update analytics section of a `type: 'hot'` report.
 * Returns { ok: true, value } or { ok: false, error }.
 */
export function validateHot(raw, offsetHours, today) {
  if (!plainObject(raw)) return { ok: false, error: 'invalid hot payload' };
  if (typeof raw.day_ts !== 'number' || !Number.isInteger(raw.day_ts) || raw.day_ts <= 0) {
    return { ok: false, error: 'invalid hot day' };
  }
  const day = dayKey(raw.day_ts, offsetHours);
  if (!isValidDayKey(day)) return { ok: false, error: 'invalid hot day' };
  if (day > today) return { ok: false, error: 'hot day in future' };
  if (day < addDays(today, -7)) return { ok: false, error: 'hot day too old' };

  const counters = [
    ['content_checks', MAX_HOT_COUNTER],
    ['content_updates', MAX_HOT_COUNTER],
    ['content_failures', MAX_HOT_COUNTER],
    ['shell_checks', MAX_HOT_COUNTER],
    ['shell_installs', MAX_HOT_COUNTER],
    ['shell_failures', MAX_HOT_COUNTER],
    ['shell_rollbacks', MAX_HOT_COUNTER],
    ['storage_bytes', MAX_HOT_STORAGE_BYTES],
  ];
  const hot = { day };
  for (const [name, max] of counters) {
    const value = hotCounter(raw[name], max);
    if (value === null) return { ok: false, error: `invalid hot ${name}` };
    hot[name] = value;
  }
  hot.shell_version = sanitizeText(raw.shell_version, 64);
  hot.content_version = sanitizeText(raw.content_version, 64);
  hot.shell_pending = raw.shell_pending ? 1 : 0;
  return { ok: true, value: hot };
}

function normalizeSessions(value) {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: 'sessions must be an array' };
  if (value.length > MAX_SESSIONS_PER_DAY) return { ok: false, error: 'too many sessions' };
  const sessions = [];
  for (const raw of value) {
    if (!plainObject(raw)) return { ok: false, error: 'invalid session' };
    const started = raw.started_at;
    const ended = raw.ended_at;
    const duration = raw.duration_ms;
    const background = raw.background_ms === undefined ? 0 : raw.background_ms;
    if (!Number.isSafeInteger(started) || started <= 0) {
      return { ok: false, error: 'invalid session start' };
    }
    if (!Number.isSafeInteger(ended) || ended < started) {
      return { ok: false, error: 'invalid session end' };
    }
    if (!Number.isSafeInteger(duration) || duration < 0 || duration > MAX_ACTIVE_MS_PER_DAY) {
      return { ok: false, error: 'invalid session duration' };
    }
    if (!Number.isSafeInteger(background) || background < 0 || background > duration) {
      return { ok: false, error: 'invalid session background' };
    }
    sessions.push({
      started_at: started,
      ended_at: ended,
      duration_ms: duration,
      background_ms: background,
    });
  }
  sessions.sort((x, y) => x.started_at - y.started_at || x.ended_at - y.ended_at);
  return { ok: true, value: sessions };
}

/**
 * Validate a report body and return a normalized object ready for D1 binding.
 * @param {unknown} payload Parsed JSON body.
 * @param {number} nowMs Server receipt time in epoch ms.
 * @param {number} offsetHours Statistical timezone offset in whole hours.
 * @param {string} [todayOverride] Optional precomputed day key (mainly for tests).
 */
export function validateReport(payload, nowMs, offsetHours, todayOverride) {
  if (!plainObject(payload)) return { ok: false, error: 'body must be a JSON object' };
  if (payload.v !== 1) return { ok: false, error: 'unsupported payload version' };
  if (!APPS.includes(payload.app)) return { ok: false, error: 'invalid app' };

  const type = payload.type === undefined ? 'open' : payload.type;
  if (type !== 'open' && type !== 'hot') return { ok: false, error: 'invalid report type' };

  if (typeof payload.install_id !== 'string' || !INSTALL_ID_RE.test(payload.install_id)) {
    return { ok: false, error: 'invalid install_id' };
  }
  if (!ID_SOURCES.includes(payload.id_source)) return { ok: false, error: 'invalid id_source' };

  const today = todayOverride || dayKey(nowMs, offsetHours);
  if (!isValidDayKey(today)) return { ok: false, error: 'invalid server day' };

  const data = payload.data === undefined ? {} : payload.data;
  if (!plainObject(data)) return { ok: false, error: 'invalid data' };
  const screen = normalizedScreen(data.screen);

  const usage = [];
  if (type === 'open' && payload.usage !== undefined) {
    if (!Array.isArray(payload.usage)) return { ok: false, error: 'usage must be an array' };
    if (payload.usage.length > MAX_USAGE_DAYS) return { ok: false, error: 'too many usage days' };
    const oldest = addDays(today, -MAX_USAGE_DAYS);
    const byDay = new Map();
    for (const item of payload.usage) {
      if (!plainObject(item)) return { ok: false, error: 'invalid usage item' };
      let day;
      if (item.day_ts !== undefined) {
        if (typeof item.day_ts !== 'number' || !Number.isInteger(item.day_ts) || item.day_ts <= 0) {
          return { ok: false, error: 'invalid usage timestamp' };
        }
        day = dayKey(item.day_ts, offsetHours);
        if (!isValidDayKey(day)) return { ok: false, error: 'invalid usage timestamp' };
      } else {
        day = item.day;
        if (!isValidDayKey(day)) return { ok: false, error: 'invalid usage day' };
      }
      if (day >= today) return { ok: false, error: 'usage day must be before today' };
      if (day < oldest) return { ok: false, error: 'usage day too old' };
      if (typeof item.active_ms !== 'number' || !Number.isInteger(item.active_ms)
          || item.active_ms < 0 || item.active_ms > MAX_ACTIVE_MS_PER_DAY) {
        return { ok: false, error: 'invalid active_ms' };
      }
      if (typeof item.session_count !== 'number' || !Number.isInteger(item.session_count)
          || item.session_count < 0 || item.session_count > MAX_SESSIONS_PER_DAY) {
        return { ok: false, error: 'invalid session_count' };
      }
      const sessionResult = normalizeSessions(item.sessions);
      if (!sessionResult.ok) return { ok: false, error: sessionResult.error };
      const sessions = sessionResult.value;
      // Duplicate day entries are merged with the same maximum semantics used by D1.
      const previous = byDay.get(day);
      if (!previous) {
        const entry = { day, active_ms: item.active_ms, session_count: item.session_count };
        if (sessions.length) entry.sessions = sessions;
        byDay.set(day, entry);
      } else {
        previous.active_ms = Math.max(previous.active_ms, item.active_ms);
        previous.session_count = Math.max(previous.session_count, item.session_count);
        if (sessions.length) {
          const merged = mergeSessionLists(previous.sessions || [], sessions);
          if (merged.length) previous.sessions = merged;
        }
      }
    }
    usage.push(...Array.from(byDay.values()).sort((a, b) => (a.day < b.day ? -1 : 1)));
  }

  let hot = null;
  if (type === 'hot') {
    const hotResult = validateHot(payload.hot, offsetHours, today);
    if (!hotResult.ok) return hotResult;
    hot = hotResult.value;
  }

  return {
    ok: true,
    value: {
      app: payload.app,
      install_id: payload.install_id,
      id_source: payload.id_source,
      type,
      ts: finiteNumber(payload.ts),
      app_version: sanitizeText(payload.app_version, 64),
      platform: PLATFORMS.includes(payload.platform) ? payload.platform : 'web',
      client_ipv4: normalizeClientIpv4(payload.client_ipv4),
      data: {
        os_name: sanitizeText(data.os_name, 32),
        os_version: sanitizeText(data.os_version, 32),
        device_model: sanitizeText(data.device_model, 64),
        device_manufacturer: sanitizeText(data.device_manufacturer, 32),
        webview_version: sanitizeText(data.webview_version, 64),
        screen_width: screen.width,
        screen_height: screen.height,
        dpr: screen.dpr,
        locale: sanitizeText(data.locale, 32),
        language: sanitizeText(data.language, 32),
        timezone: sanitizeText(data.timezone, 64),
        network: sanitizeText(data.network, 24),
        is_native: data.is_native === true,
        is_pwa: data.is_pwa === true,
      },
      usage,
      hot,
    },
  };
}
