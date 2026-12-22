#!/usr/bin/env node
/**
 * usage-stats 历史记录地区回填脚本（可重复执行）。
 *
 * 读取 installations 中 geo_source 为空的历史行、此前被标记为 cf 但缺少
 * geo_ip 的 IPv6 行，以及此前用旧逻辑写入的 ip2region IPv6 行（xdb 的粗粒度
 * 区间此前会被误解析为运营商总部所在城市，需要重新按阈值判定）。用 ip2region
 * IPv4/IPv6 xdb 解析 original_ip（代理时）或 ip（直连时）；仅当解析结果为中国
 * 大陆、带城市且 IPv6 区间为 /48 或更长时写入
 * geo_country/geo_region/geo_city/geo_isp/geo_source/geo_ip/geo_updated_at。
 * 其他行写回 Cloudflare 字段并标记 geo_source = 'cf'，因此不会再次被本脚本
 * 选中。
 *
 * 依赖环境变量：
 *   CLOUDFLARE_API_TOKEN、CLOUDFLARE_ACCOUNT_ID、USAGE_DATABASE_ID
 *   XDB_PATH   本地 ip2region_v4.xdb
 *   XDB_V6_PATH 本地 ip2region_v6.xdb（可选；缺失时 IPv6 行标记为 cf 兜底）
 * 可选：BACKFILL_BATCH（默认 200）、BACKFILL_MAX_ROWS（默认 0=不限）
 *
 * 用法：
 *   node scripts/backfill-usage-geo.js
 */

const fs = require('fs');

const DATABASE_ID = process.env.USAGE_DATABASE_ID || '';
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const XDB_PATH = process.env.XDB_PATH || '';
const XDB_V6_PATH = process.env.XDB_V6_PATH || '';
const BATCH_LIMIT = Math.max(1, Math.min(500, Number(process.env.BACKFILL_BATCH) || 200));
const MAX_ROWS = Number(process.env.BACKFILL_MAX_ROWS) || 0;

function requireEnv() {
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'USAGE_DATABASE_ID', 'XDB_PATH']) {
    if (!process.env[name]) {
      console.error(`缺少环境变量: ${name}`);
      process.exit(1);
    }
  }
}

async function d1Query(sql, params = []) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    },
  );
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.success) {
    throw new Error(`D1 查询失败: HTTP ${res.status} ${JSON.stringify((body && body.errors) || body)}`);
  }
  return (body.result && body.result[0] && body.result[0].results) || [];
}

async function main() {
  requireEnv();
  const geoUrl = require('url').pathToFileURL(
    require('path').resolve(__dirname, '..', 'workers', 'usage-stats', 'src', 'geo.js'),
  ).href;
  const { Searcher, lookupXdbRegion } = await import(geoUrl);

  const searchers = [new Searcher(new Uint8Array(fs.readFileSync(XDB_PATH)))];
  if (XDB_V6_PATH && fs.existsSync(XDB_V6_PATH)) {
    searchers.push(new Searcher(new Uint8Array(fs.readFileSync(XDB_V6_PATH))));
    console.log('已加载 IPv6 ip2region xdb');
  } else {
    console.log('未提供 IPv6 xdb，IPv6 地址将标记为 cf 兜底');
  }

  let processed = 0;
  let updated = 0;
  let cfMarked = 0;
  let lastRowId = 0;

  while (MAX_ROWS === 0 || processed < MAX_ROWS) {
    const limit = MAX_ROWS > 0 ? Math.min(BATCH_LIMIT, MAX_ROWS - processed) : BATCH_LIMIT;
    // Trusted IPv6 rows stay geo_source='ip2region' with an IPv6 geo_ip, so page
    // by rowid instead of re-selecting the same rows in an endless loop.
    const rows = await d1Query(
      `SELECT rowid, app, install_id, original_ip, ip
       FROM installations
       WHERE rowid > ?
         AND (geo_source IS NULL OR geo_source = ''
              OR (geo_source = 'cf' AND (geo_ip IS NULL OR geo_ip = ''))
              OR (geo_source = 'ip2region' AND geo_ip LIKE '%:%'))
       ORDER BY rowid LIMIT ${limit}`,
      [lastRowId],
    );
    if (!rows.length) break;
    lastRowId = rows[rows.length - 1].rowid;

    const updates = [];
    const fallback = [];
    for (const row of rows) {
      processed += 1;
      const rawIp = row.original_ip || row.ip || '';
      const result = lookupXdbRegion(searchers, rawIp);
      if (result) {
        updates.push({ rowid: row.rowid, ...result, updated_at: Date.now() });
      } else {
        fallback.push({ rowid: row.rowid, ip: rawIp });
      }
    }

    for (const u of updates) {
      await d1Query(
        `UPDATE installations SET
           geo_country = ?, geo_region = ?, geo_city = ?, geo_isp = ?,
           geo_source = 'ip2region', geo_ip = ?, geo_updated_at = ?
         WHERE rowid = ?`,
        [u.country, u.region, u.city, u.isp, u.ip, u.updated_at, u.rowid],
      );
      updated += 1;
    }
    for (const f of fallback) {
      // Clear any stale xdb geo_* values (e.g. a coarse IPv6 range that used to
      // be written as ip2region) so statistics fall back to Cloudflare fields.
      // Single-row updates stay well below D1's bound-parameter limit.
      await d1Query(
        `UPDATE installations SET
           geo_country = NULL, geo_region = NULL, geo_city = NULL, geo_isp = NULL,
           geo_source = 'cf', geo_ip = ?, geo_updated_at = ?
         WHERE rowid = ?`,
        [f.ip || null, Date.now(), f.rowid],
      );
      cfMarked += 1;
    }
    console.log(`已扫描 ${processed} 行，回填 ${updated} 行，标记为 cf 兜底 ${cfMarked} 行`);
    if (rows.length < limit) break;
  }
  console.log(`完成：扫描 ${processed} 行，回填 ${updated} 行，cf 兜底 ${cfMarked} 行`);
}

main().catch((error) => {
  console.error('回填失败:', error.message);
  process.exit(1);
});
