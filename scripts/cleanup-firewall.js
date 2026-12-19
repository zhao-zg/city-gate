#!/usr/bin/env node
/**
 * 清理 setup-firewall.js 历史上创建、但当前配置中已不存在的 WAF Custom Rules。
 *
 * 安全边界：
 *   - 只读取所有可访问 Zone 的 WAF Custom Rules；
 *   - 只删除 description 严格匹配脚本历史模板，且当前配置中不再需要的规则；
 *   - 其它规则（手动创建、其它规则类型）保持不动；
 *   - 支持 DRY_RUN=1 预览。
 *
 * 环境变量：
 *   CLOUDFLARE_API_TOKEN / CLOUDFLARE_API_TOKEN_2 / ... — 与 setup-firewall 相同
 *   TOKEN_KEY（可选）    — 只处理指定账户，例如 default / account2
 *   TARGET_ZONES（可选） — 逗号分隔，只处理这些 Zone；不设则扫描账户下所有 Zone
 *   DRY_RUN（可选）      — 1 / true 时只预览，不删除
 *
 * 用法：
 *   DRY_RUN=1 node scripts/cleanup-firewall.js
 *   node scripts/cleanup-firewall.js
 */

const sc = require('./sync-cname');
const { buildFirewallConfig } = require('./setup-firewall');

const CF_API = 'https://api.cloudflare.com/client/v4';

const GEO_RESTRICT_RE = /^[A-Za-z0-9][\w-]*-geo-restrict \(block non-[^)]*\)$/i;
const SCHEDULE_RE = /^[A-Za-z0-9][\w-]*-schedule \([^)]*, Docker controlled\)$/i;

function isLegacyRule(rule) {
  const description = (rule && rule.description || '').trim();
  return GEO_RESTRICT_RE.test(description) || SCHEDULE_RE.test(description);
}

function isDryRun() {
  return process.env.DRY_RUN === '1' || process.env.DRY_RUN === 'true';
}

async function cfRequest(path, tokenKey, options = {}) {
  const token = sc.getToken(tokenKey);
  const res = await fetch(`${CF_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Cloudflare API 返回非 JSON（HTTP ${res.status}，path: ${path}）`);
  }
  return { status: res.status, json };
}

function apiError(json, fallback) {
  return json?.errors?.map(e => e.message).join('; ') || fallback;
}

function isMissingRuleset(status, json) {
  if (status === 404) return true;
  return status < 500 && json?.errors?.some(e => /ruleset.*(not found|does not exist|missing)|no ruleset|could not find.*ruleset/i.test(e.message || ''));
}

async function listZones(tokenKey) {
  const zones = [];
  let page = 1;
  let totalPages = 1;
  do {
    const { status, json } = await cfRequest(`/zones?per_page=50&page=${page}`, tokenKey);
    if (status >= 400 || !json?.success) {
      throw new Error(`获取 Zone 列表失败: ${apiError(json, `HTTP ${status}`)}`);
    }
    zones.push(...(json.result || []));
    totalPages = json.result_info?.total_pages || 1;
    page++;
  } while (page <= totalPages);
  return zones;
}

async function getEntrypoint(zoneId, tokenKey) {
  const { status, json } = await cfRequest(
    `/zones/${zoneId}/rulesets/phases/http_request_firewall_custom/entrypoint`,
    tokenKey
  );
  if (isMissingRuleset(status, json)) return null;
  if (status >= 400 || !json?.success) {
    throw new Error(apiError(json, `HTTP ${status}`));
  }
  return json.result;
}

async function deleteRule(zoneId, rulesetId, ruleId, tokenKey) {
  const { status, json } = await cfRequest(
    `/zones/${zoneId}/rulesets/${rulesetId}/rules/${ruleId}`,
    tokenKey,
    { method: 'DELETE' }
  );
  if (status >= 400 || (json && json.success === false)) {
    throw new Error(apiError(json, `HTTP ${status}`));
  }
}

async function processZone(zone, desired, tokenKey, dryRun) {
  const zoneName = zone.name;
  let ruleset;
  try {
    ruleset = await getEntrypoint(zone.id, tokenKey);
  } catch (e) {
    console.error(`  ✗ 读取 WAF Custom Rules 失败: ${e.message}`);
    return { removed: 0, kept: 0, errors: 1 };
  }

  if (!ruleset || !Array.isArray(ruleset.rules) || ruleset.rules.length === 0) {
    console.log('  无 WAF Custom Rules，跳过');
    return { removed: 0, kept: 0, errors: 0 };
  }

  const desiredDescriptions = desired.get(`${tokenKey}:${zoneName.toLowerCase()}`) || new Set();
  const rules = ruleset.rules;
  console.log(`  现有 Custom Rules: ${rules.length} 条`);

  const targets = rules.filter(r => isLegacyRule(r) && !desiredDescriptions.has(r.description));
  const protectedRules = rules.filter(r => isLegacyRule(r) && desiredDescriptions.has(r.description));
  if (protectedRules.length > 0) {
    console.log(`  保留当前配置仍需要的旧模板规则: ${protectedRules.length} 条`);
  }

  if (targets.length === 0) {
    console.log('  没有需要清理的旧规则');
    return { removed: 0, kept: rules.length, errors: 0 };
  }

  for (const rule of targets) {
    const status = rule.enabled ? 'enabled' : 'disabled';
    console.log(`  ${dryRun ? '[DRY_RUN] 将删除' : '删除'} [${status}] ${rule.description || '(无描述)'}`);
    console.log(`           ${rule.expression || ''}`);
  }

  if (dryRun) {
    return { removed: targets.length, kept: rules.length - targets.length, errors: 0 };
  }

  let removed = 0;
  const failures = [];
  for (const rule of targets) {
    try {
      await deleteRule(zone.id, ruleset.id, rule.id, tokenKey);
      removed++;
      console.log(`  ✓ 已删除: ${rule.description || rule.id}`);
    } catch (e) {
      failures.push(`${rule.description || rule.id}: ${e.message}`);
      console.error(`  ✗ 删除失败 ${rule.description || rule.id}: ${e.message}`);
    }
  }

  if (failures.length === 0) {
    // 删除后复查，避免漏删
    try {
      const after = await getEntrypoint(zone.id, tokenKey);
      const left = (after?.rules || []).filter(r => isLegacyRule(r) && !desiredDescriptions.has(r.description));
      if (left.length > 0) {
        failures.push(`删除后仍残留 ${left.length} 条旧规则`);
        for (const r of left) console.error(`  ✗ 仍残留: ${r.description || r.id}`);
      } else {
        console.log('  ✓ 复查通过：无残留旧规则');
      }
    } catch (e) {
      failures.push(`复查失败: ${e.message}`);
      console.error(`  ✗ 复查失败: ${e.message}`);
    }
  }

  if (failures.length > 0) {
    console.error(`  ✗ Zone ${zoneName} 清理失败: ${failures.join('; ')}`);
    return { removed, kept: rules.length - targets.length, errors: failures.length };
  }

  return { removed, kept: rules.length - targets.length, errors: 0 };
}

async function main() {
  const dryRun = isDryRun();
  const tokenKey = process.env.TOKEN_KEY || 'default';

  console.log('╔════════════════════════════════════════════════╗');
  console.log('║  清理脚本遗留的 WAF Custom Rules                 ║');
  console.log('╚════════════════════════════════════════════════╝');
  console.log(`  账户: ${tokenKey}  模式: ${dryRun ? 'DRY_RUN（仅预览）' : '实际删除'}`);

  if (dryRun) {
    console.log('  ⚠  DRY_RUN 模式 — 不会执行任何删除\n');
  }

  // 当前配置仍需要的规则描述，必须保留
  const desired = new Map();
  try {
    for (const zr of buildFirewallConfig()) {
      desired.set(`${zr.tokenKey}:${zr.zoneName.toLowerCase()}`, new Set(zr.rules.map(r => r.description)));
    }
  } catch (e) {
    throw new Error(`解析当前 Firewall 配置失败，已中止清理: ${e.message}`);
  }

  const targetFilter = (process.env.TARGET_ZONES || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  let zones = await listZones(tokenKey);
  if (targetFilter.length > 0) {
    const allowed = new Set(targetFilter);
    zones = zones.filter(z => allowed.has(z.name.toLowerCase()));
    console.log(`  TARGET_ZONES 过滤后: ${zones.length} 个 Zone`);
  } else {
    console.log(`  账户下共 ${zones.length} 个 Zone`);
  }

  if (zones.length === 0) {
    console.log('  没有可访问的 Zone，退出');
    return;
  }

  let totalRemoved = 0;
  let totalKept = 0;
  let totalErrors = 0;

  for (const zone of zones) {
    console.log(`\n━━━ Zone: ${zone.name} ━━━`);
    const result = await processZone(zone, desired, tokenKey, dryRun);
    totalRemoved += result.removed;
    totalKept += result.kept;
    totalErrors += result.errors;
  }

  console.log('\n━━━ 汇总 ━━━');
  console.log(`  Zones: ${zones.length}  ${dryRun ? '将删除' : '已删除'}: ${totalRemoved}  保留: ${totalKept}  错误: ${totalErrors}`);

  if (totalErrors > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch(e => {
    console.error('致命错误:', e.message);
    process.exit(1);
  });
}

module.exports = {
  isLegacyRule,
  listZones,
  getEntrypoint,
  deleteRule,
  processZone,
};
