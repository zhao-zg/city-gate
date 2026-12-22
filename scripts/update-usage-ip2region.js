#!/usr/bin/env node
/**
 * usage-stats 离线 IP 库（ip2region IPv4 xdb）上传脚本。
 *
 * - 自动查找或创建名为 usage-stats-GEO 的 KV namespace，并把 id 写回
 *   workers/usage-stats/wrangler.toml 的 [[kv_namespaces]] binding = "GEO_KV"。
 * - 下载 ip2region 最新 release 的 data/ip2region_v4.xdb，以二进制值写入 KV
 *   的 `ip2region_v4.xdb`（Worker 侧懒加载到内存并缓存）。
 *
 * 环境变量：
 *   CLOUDFLARE_API_TOKEN        必需，Account:Read + KV:Edit 权限
 *   CLOUDFLARE_ACCOUNT_ID      必需
 *   USAGE_GEO_KV_NAMESPACE_ID   可选，直接指定 namespace id（跳过查找/创建）
 *   IP2REGION_VERSION           可选，指定 release tag（默认取最新）
 *   FORCE_UPLOAD                可选，设为 1 时即使 KV 已有也重新上传
 *   USAGE_GEO_SYNC_TOML_ONLY    可选，设为 1 时只查找/创建 namespace 并写回
 *                               wrangler.toml，不下载/上传 xdb
 *
 * 用法：node scripts/update-usage-ip2region.js
 */

const fs = require('fs');
const path = require('path');

const V4_KEY = 'ip2region_v4.xdb';
const VERSION_KEY = 'ip2region_version';
const KV_NAMESPACE_TITLE = process.env.USAGE_GEO_KV_TITLE || 'usage-stats-GEO';
const TOML_PATH = process.env.USAGE_WRANGLER_TOML_PATH
  || path.resolve(__dirname, '..', 'workers', 'usage-stats', 'wrangler.toml');

function requireEnv() {
  if (!process.env.CLOUDFLARE_API_TOKEN) {
    console.error('缺少环境变量: CLOUDFLARE_API_TOKEN');
    process.exit(1);
  }
}

let accountIdCache = null;
async function resolveAccountId() {
  if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
  if (accountIdCache) return accountIdCache;
  const res = await fetch('https://api.cloudflare.com/client/v4/accounts', {
    headers: { Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` },
  });
  const body = await res.json();
  if (!res.ok || !body.success || !Array.isArray(body.result) || body.result.length === 0) {
    throw new Error('无法确定 Cloudflare 账户 ID，请设置 CLOUDFLARE_ACCOUNT_ID');
  }
  accountIdCache = body.result[0].id;
  return accountIdCache;
}

async function cfApi(pathSuffix, options = {}) {
  const accountId = await resolveAccountId();
  return fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}${pathSuffix}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
      ...options.headers,
    },
  });
}

async function findKvNamespace() {
  const res = await cfApi('/storage/kv/namespaces');
  if (!res.ok) throw new Error(`列出 KV namespace 失败: HTTP ${res.status} ${await res.text()}`);
  const data = await res.json();
  if (!data.success) throw new Error(`列出 KV namespace 失败: ${JSON.stringify(data.errors)}`);
  const found = (data.result || []).find((ns) => ns.title === KV_NAMESPACE_TITLE);
  return found ? found.id : null;
}

async function createKvNamespace() {
  console.log(`创建 KV namespace "${KV_NAMESPACE_TITLE}"...`);
  const res = await cfApi('/storage/kv/namespaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: KV_NAMESPACE_TITLE }),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(`创建 KV namespace 失败: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  }
  return data.result.id;
}

async function ensureKvNamespace() {
  if (process.env.USAGE_GEO_KV_NAMESPACE_ID) {
    console.log(`使用环境变量指定 KV namespace: ${process.env.USAGE_GEO_KV_NAMESPACE_ID}`);
    return process.env.USAGE_GEO_KV_NAMESPACE_ID;
  }
  const existing = await findKvNamespace();
  if (existing) {
    console.log(`找到 KV namespace "${KV_NAMESPACE_TITLE}": ${existing}`);
    return existing;
  }
  const created = await createKvNamespace();
  console.log(`创建 KV namespace 成功: ${created}`);
  return created;
}

function writeKvIdToWranglerToml(namespaceId) {
  if (!fs.existsSync(TOML_PATH)) {
    console.warn(`wrangler.toml 不存在: ${TOML_PATH}，跳过写入`);
    return;
  }
  const content = fs.readFileSync(TOML_PATH, 'utf8');
  const pattern = /(\[\[kv_namespaces\]\]\s*\nbinding\s*=\s*"GEO_KV"\s*\nid\s*=\s*)"[^"]*"/;
  if (!pattern.test(content)) {
    console.warn('wrangler.toml 中未找到 GEO_KV 绑定，跳过写入');
    return;
  }
  if (content.match(pattern)[1] && new RegExp(`binding\\s*=\\s*"GEO_KV"\\s*\\nid\\s*=\\s*"${namespaceId}"`).test(content)) {
    console.log('wrangler.toml 中 GEO_KV id 已是最新');
    return;
  }
  fs.writeFileSync(TOML_PATH, content.replace(pattern, `$1"${namespaceId}"`), 'utf8');
  console.log(`已将 GEO_KV namespace id 写入 wrangler.toml: ${namespaceId}`);
}

async function getReleaseTag() {
  const specified = process.env.IP2REGION_VERSION;
  if (specified) {
    return specified.startsWith('v') ? specified : `v${specified}`;
  }
  const res = await fetch('https://api.github.com/repos/lionsoul2014/ip2region/releases/latest', {
    headers: { 'User-Agent': 'city-gate-update-script', Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`获取 ip2region release 失败: HTTP ${res.status}`);
  const data = await res.json();
  return data.tag_name;
}

async function downloadV4(tag) {
  const url = `https://github.com/lionsoul2014/ip2region/raw/${tag}/data/ip2region_v4.xdb`;
  console.log(`下载 ${tag} 的 ${url}`);
  const res = await fetch(url, { headers: { 'User-Agent': 'city-gate-update-script' } });
  if (!res.ok) throw new Error(`下载 v4 xdb 失败: HTTP ${res.status}`);
  const buffer = new Uint8Array(await res.arrayBuffer());
  console.log(`v4 xdb 大小: ${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB`);
  if (buffer.byteLength < 512 * 1024) throw new Error('v4 xdb 看起来不完整');
  return buffer;
}

async function kvExists(namespaceId, key) {
  const res = await cfApi(`/storage/kv/namespaces/${namespaceId}/values/${key}`, { method: 'GET' });
  if (res.status === 404) return false;
  if (res.ok) return true;
  throw new Error(`KV 存在性检查失败: HTTP ${res.status} key=${key}`);
}

async function readKvText(namespaceId, key) {
  const res = await cfApi(`/storage/kv/namespaces/${namespaceId}/values/${key}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`KV 读取失败: HTTP ${res.status} key=${key}`);
  return res.text();
}

async function putKvValue(namespaceId, key, value, metadata = {}) {
  const metaParam = Object.keys(metadata).length > 0
    ? `&metadata=${encodeURIComponent(JSON.stringify(metadata))}`
    : '';
  const res = await cfApi(
    `/storage/kv/namespaces/${namespaceId}/values/${key}?${metaParam.replace(/^&/, '')}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: value,
    },
  );
  if (!res.ok) throw new Error(`KV 写入失败: HTTP ${res.status} ${await res.text()}`);
}

async function main() {
  requireEnv();
  const namespaceId = await ensureKvNamespace();
  writeKvIdToWranglerToml(namespaceId);
  if (process.env.USAGE_GEO_SYNC_TOML_ONLY === '1') {
    console.log('仅同步 wrangler.toml 的 GEO_KV id，跳过 xdb 下载/上传');
    return;
  }

  const tag = await getReleaseTag();
  const currentVersion = await readKvText(namespaceId, VERSION_KEY);
  const hasV4 = await kvExists(namespaceId, V4_KEY);
  const force = process.env.FORCE_UPLOAD === '1';
  if (hasV4 && currentVersion === tag && !force) {
    console.log(`KV 已是 ${tag} 且 v4 键存在，跳过（FORCE_UPLOAD=1 可强制上传）`);
    return;
  }

  const buffer = await downloadV4(tag);
  await putKvValue(namespaceId, V4_KEY, buffer, {
    version: tag,
    updated_at: new Date().toISOString(),
  });
  await putKvValue(
    namespaceId,
    VERSION_KEY,
    new TextEncoder().encode(tag),
    { updated_at: new Date().toISOString() },
  );
  console.log(`完成: ${V4_KEY} 已更新到 ${tag} (namespace ${namespaceId})`);
}

main().catch((error) => {
  console.error('更新失败:', error.message);
  process.exit(1);
});
