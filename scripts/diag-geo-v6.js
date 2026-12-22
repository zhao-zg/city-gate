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
    sources: `SELECT geo_source, COUNT(*) AS n, SUM(CASE WHEN geo_ip LIKE '%:%' THEN 1 ELSE 0 END) AS v6, SUM(CASE WHEN ip LIKE '%:%' THEN 1 ELSE 0 END) AS conn_v6, SUM(CASE WHEN original_ip LIKE '%:%' THEN 1 ELSE 0 END) AS orig_v6 FROM installations GROUP BY geo_source`,
    top_cities: `SELECT geo_country, geo_region, geo_city, COUNT(*) AS n, SUM(CASE WHEN geo_ip LIKE '%:%' THEN 1 ELSE 0 END) AS v6 FROM installations GROUP BY geo_country, geo_region, geo_city ORDER BY n DESC LIMIT 20`,
    top_countries: `SELECT geo_country, COUNT(*) AS n FROM installations GROUP BY geo_country ORDER BY n DESC LIMIT 15`,
    v6_prefix: `SELECT substr(geo_ip, 1, 7) AS pfx, geo_region, geo_city, geo_isp, COUNT(*) AS n FROM installations WHERE geo_ip LIKE '%:%' GROUP BY pfx, geo_region, geo_city, geo_isp ORDER BY n DESC LIMIT 25`,
    fallback: `SELECT geo_source, geo_ip, geo_region, geo_city, COUNT(*) AS n FROM installations WHERE (geo_source IS NULL OR geo_source = '') GROUP BY geo_source, geo_ip, geo_region, geo_city LIMIT 10`,
    cf_vs_geo: `SELECT country, region, city, geo_country, geo_region, geo_city, geo_source, COUNT(*) AS n FROM installations WHERE geo_source = 'ip2region' GROUP BY country, region, city, geo_country, geo_region, geo_city, geo_source ORDER BY n DESC LIMIT 15`,
    app_split: `SELECT app, CASE WHEN geo_region = '北京市' OR geo_city = '北京市' THEN 'beijing' ELSE 'other' END AS bucket, COUNT(*) AS n FROM installations GROUP BY app, bucket ORDER BY app, bucket`,
  };
  for (const [name, sql] of Object.entries(queries)) {
    console.log(`\n=== ${name} ===`);
    const rows = await query(dbId, sql);
    for (const row of rows) console.log(JSON.stringify(row));
  }
  const samples = await query(dbId, `SELECT rowid, app, install_id, ip, original_ip, is_proxy, country, region, city, geo_country, geo_region, geo_city, geo_isp, geo_source FROM installations WHERE geo_region = '北京市' ORDER BY rowid DESC LIMIT 40`);
  console.log('\n=== beijing_samples ===');
  for (const row of samples) console.log(JSON.stringify(row));
}
main().catch((e) => { console.error(e.message); process.exit(1); });
