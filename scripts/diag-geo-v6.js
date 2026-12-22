#!/usr/bin/env node
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
async function api(path, options = {}) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || !body.success) {
    throw new Error(`API 失败: HTTP ${res.status} ${JSON.stringify((body && body.errors) || body)}`);
  }
  return body.result;
}
async function query(dbId, sql) {
  const result = await api(`/accounts/${ACCOUNT}/d1/database/${dbId}/query`, {
    method: 'POST', body: JSON.stringify({ sql }),
  });
  return (result && result[0] && result[0].results) || [];
}
async function main() {
  const dbs = await api(`/accounts/${ACCOUNT}/d1/database`);
  const list = Array.isArray(dbs) ? dbs : (dbs.result || []);
  const db = list.find((d) => (d.name || d.database_name) === 'app-usage-stats');
  if (!db) throw new Error('未找到 app-usage-stats');
  const dbId = db.uuid || db.id || db.database_id;
  console.log('D1 database id:', dbId);
  const queries = {
    conflict_all: `SELECT CASE WHEN geo_ip LIKE '%:%' THEN 'v6' ELSE 'v4' END AS fam,
        CASE WHEN geo_region = '北京市' THEN 'geo_bj' ELSE 'geo_other' END AS geo_bj,
        CASE WHEN country = 'CN' AND region IN ('Beijing','beijing') THEN 'cf_bj'
             WHEN country = 'CN' AND (region IS NULL OR region = '' OR region = '0') THEN 'cf_empty'
             WHEN country = 'CN' THEN 'cf_other'
             ELSE 'cf_' || COALESCE(country,'null') END AS cf_bucket,
        COUNT(*) AS n
      FROM installations WHERE geo_source = 'ip2region' GROUP BY fam, geo_bj, cf_bucket ORDER BY n DESC`,
    cf_region_top: `SELECT country, region, city, COUNT(*) AS n FROM installations WHERE geo_source = 'ip2region' GROUP BY country, region, city ORDER BY n DESC LIMIT 30`,
    bj_breakdown: `SELECT CASE WHEN geo_ip LIKE '%:%' THEN 'v6' ELSE 'v4' END AS fam, country, region, city, geo_isp, COUNT(*) AS n FROM installations WHERE geo_source = 'ip2region' AND geo_region = '北京市' GROUP BY fam, country, region, city, geo_isp ORDER BY n DESC LIMIT 30`,
    cf_source_rows: `SELECT country, region, city, COUNT(*) AS n FROM installations WHERE geo_source = 'cf' GROUP BY country, region, city ORDER BY n DESC LIMIT 15`,
    non_cn: `SELECT geo_country, country, geo_region, region, geo_city, city, COUNT(*) AS n FROM installations WHERE geo_source IS NOT NULL AND geo_country <> 'CN' GROUP BY geo_country, country, geo_region, region, geo_city, city ORDER BY n DESC LIMIT 15`,
    isp_zero: `SELECT CASE WHEN geo_ip LIKE '%:%' THEN 'v6' ELSE 'v4' END AS fam, COUNT(*) AS n FROM installations WHERE geo_source = 'ip2region' AND (geo_isp IS NULL OR geo_isp = '' OR geo_isp = '0') GROUP BY fam`,
    totals: `SELECT COUNT(*) AS total, SUM(CASE WHEN geo_source = 'ip2region' THEN 1 ELSE 0 END) AS ip2region, SUM(CASE WHEN geo_source = 'cf' THEN 1 ELSE 0 END) AS cf, SUM(CASE WHEN geo_source IS NULL OR geo_source = '' THEN 1 ELSE 0 END) AS pending FROM installations`,
  };
  for (const [name, sql] of Object.entries(queries)) {
    console.log(`\n=== ${name} ===`);
    const rows = await query(dbId, sql);
    for (const row of rows) console.log(JSON.stringify(row));
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });
