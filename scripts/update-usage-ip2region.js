#!/usr/bin/env node
/**
 * usage-stats 离线 IP 库（ip2region IPv4 + IPv6 xdb）上传脚本。
 *
 * - 自动查找或创建名为 usage-stats-GEO 的 KV namespace，并把 id 写回
 *   workers/usage-stats/wrangler.toml 的 [[kv_namespaces]] binding = "GEO_KV"。
 * - 下载 ip2region 最新 release 的 data/ip2region_v4.xdb，以二进制值写入 KV
 *   的 `ip2region_v4.xdb`。
 * - 下载 data/ip2region_v6.xdb（约 37MB，超过 KV 单值 25MiB 限制），拆成
 *   两个分片写入 KV：`ip2region_v6_part1`、`ip2region_v6_part2`。
 *   Worker 侧懒加载 v4/v6 到内存并缓存。
 *
 * 环境变量：
 *   CLOUDFLARE_API_TOKEN        必需，Account:Read + KV:Edit 权限
 *   CLOUDFLARE_ACCOUNT_ID      必需
 *   USAGE_GEO_KV_NAMESPACE_ID   可选，直接指定 namespace id（跳过查找/创建）
 *   IP2REGION_VERSION           可选，指定 release tag（默认取最新）
 *   FORCE_UPLOAD                可选，设为 1 时即使 KV 已有也重新上传
 *   SKIP_V6                     可选，设为 1 时跳过 v6 xdb 下载/上传
 *   USAGE_GEO_SYNC_TOML_ONLY    可选，设为 1 时只查找/创建 namespace 并写回
 *                               wrangler.toml，不下载/上传 xdb
 *
 * 用法：node scripts/update-usage-ip2region.js
 */

const fs = require('fs');
const path = require('path');

const V4_KEY = 'ip2region_v4.xdb';
const V6_KEYS = ['ip2region_v6_part1', 'ip2region_v6_part2'];
const VERSION_KEY = 'ip2region_version';
// KV value limit is 25 MiB; the ~37 MB IPv6 xdb is split into two ~18.6 MB parts.
const KV_MAX_PART_SIZE = 25 * 1024 * 1024;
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
  const headers = { 'User-Agent': 'city-gate-update-script', Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch('https://api.github.com/repos/lionsoul2014/ip2region/releases/latest', {
    headers,
  });
  if (!res.ok) {
    // Shared GitHub Actions runner IPs frequently hit the unauthenticated rate
    // limit (HTTP 403). Let the caller fall back to existing KV state instead
    // of failing the whole deploy.
    console.warn(`获取 ip2region release 失败: HTTP ${res.status}`);
    return null;
  }
  const data = await res.json();
  return data.tag_name || null;
}

async function downloadXdb(tag, name, minBytes) {
  const url = `https://github.com/lionsoul2014/ip2region/raw/${tag}/data/${name}`;
  console.log(`下载 ${tag} 的 ${url}`);
  const res = await fetch(url, { headers: { 'User-Agent': 'city-gate-update-script' } });
  if (!res.ok) throw new Error(`下载 ${name} 失败: HTTP ${res.status}`);
  const buffer = new Uint8Array(await res.arrayBuffer());
  console.log(`${name} 大小: ${(buffer.byteLength / 1024 / 1024).toFixed(1)} MB`);
  if (buffer.byteLength < minBytes) throw new Error(`${name} 看起来不完整`);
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

/** Split the IPv6 xdb into KV-sized shards and upload each shard. */
async function putShardedXdb(namespaceId, keys, buffer) {
  const totalSize = buffer.byteLength;
  const partSize = Math.ceil(totalSize / keys.length);
  if (partSize > KV_MAX_PART_SIZE) {
    const needed = Math.ceil(totalSize / KV_MAX_PART_SIZE);
    throw new Error(
      `v6 xdb (${(totalSize / 1024 / 1024).toFixed(1)} MB) 需要至少 ${needed} 个分片，`
      + `但只提供了 ${keys.length} 个 key`,
    );
  }
  for (let i = 0; i < keys.length; i++) {
    const start = i * partSize;
    const end = Math.min(start + partSize, totalSize);
    const chunk = buffer.slice(start, end);
    console.log(`上传分片 ${i + 1}/${keys.length}: ${keys[i]} (${(chunk.byteLength / 1024 / 1024).toFixed(1)} MB)`);
    await putKvValue(namespaceId, keys[i], chunk, {
      part: i + 1,
      total_parts: keys.length,
      total_size: totalSize,
    });
  }
}

async function main() {
  requireEnv();
  const namespaceId = await ensureKvNamespace();
  writeKvIdToWranglerToml(namespaceId);
  if (process.env.USAGE_GEO_SYNC_TOML_ONLY === '1') {
    console.log('仅同步 wrangler.toml 的 GEO_KV id，跳过 xdb 下载/上传');
    return;
  }

  const skipV6 = process.env.SKIP_V6 === '1';
  const force = process.env.FORCE_UPLOAD === '1';
  const hasV4 = await kvExists(namespaceId, V4_KEY);
  let hasV6 = false;
  if (!skipV6) {
    hasV6 = true;
    for (const key of V6_KEYS) {
      if (!(await kvExists(namespaceId, key))) {
        hasV6 = false;
        break;
      }
    }
  }
  const allUploaded = hasV4 && (skipV6 || hasV6);

  // The release lookup is only needed to decide whether the KV copy is stale.
  const tag = await getReleaseTag();
  if (!tag) {
    if (allUploaded && !force) {
      console.log('无法查询 ip2region 最新版本（可能被限流），KV 已有 xdb，跳过上传并继续部署');
      return;
    }
    throw new Error('无法查询 ip2region release（可能被 GitHub API 限流，可设置 IP2REGION_VERSION 或 GITHUB_TOKEN）');
  }

  let refresh = force;
  if (allUploaded && !force) {
    const currentVersion = await readKvText(namespaceId, VERSION_KEY);
    if (currentVersion === tag) {
      console.log(`KV 已是 ${tag} 且 v4/v6 键存在，跳过（FORCE_UPLOAD=1 可强制上传）`);
      return;
    }
    console.log(`KV 版本 ${currentVersion || '(未知)'} 升级到 ${tag}，将重新下载并上传 xdb`);
    refresh = true;
  }
  await uploadXdb(namespaceId, tag, skipV6, refresh, hasV4, hasV6);
}

async function uploadXdb(namespaceId, tag, skipV6, force, hasV4, hasV6) {
  if (!hasV4 || force) {
    const v4 = await downloadXdb(tag, 'ip2region_v4.xdb', 512 * 1024);
    await putKvValue(namespaceId, V4_KEY, v4, {
      version: tag,
      updated_at: new Date().toISOString(),
    });
  } else {
    console.log(`KV 已有 ${V4_KEY}，跳过（FORCE_UPLOAD=1 可强制上传）`);
  }

  if (skipV6) {
    console.log('SKIP_V6=1，跳过 IPv6 xdb');
  } else if (!hasV6 || force) {
    try {
      const v6 = await downloadXdb(tag, 'ip2region_v6.xdb', 5 * 1024 * 1024);
      await putShardedXdb(namespaceId, V6_KEYS, v6);
    } catch (error) {
      // v6 失败不应阻塞 v4 部署
      console.warn(`v6 xdb 处理失败（不影响 v4）: ${error.message}`);
    }
  } else {
    console.log(`KV 已有 ${V6_KEYS.join(', ')}，跳过（FORCE_UPLOAD=1 可强制上传）`);
  }

  await putKvValue(
    namespaceId,
    VERSION_KEY,
    new TextEncoder().encode(tag),
    { updated_at: new Date().toISOString() },
  );
  console.log(`完成: v4=${V4_KEY}${skipV6 ? '' : `, v6=${V6_KEYS.join(', ')}`} 已更新到 ${tag} (namespace ${namespaceId})`);
}

main().catch((error) => {
  console.error('更新失败:', error.message);
  process.exit(1);
});
