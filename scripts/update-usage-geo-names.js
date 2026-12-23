#!/usr/bin/env node
/**
 * 生成 usage-stats 的中英文省/市名称归一表（workers/usage-stats/src/geo-names.js）。
 *
 * 合并展示逻辑需要把 ip2region 写入的中文地名（如「广东省」「深圳市」）与
 * Cloudflare 回退写入的英文地名（如「Guangdong」「Shenzhen」）映射到同一个
 * 展示名。本脚本读取 ip2region IPv4/IPv6 xdb 中出现过的中国省/市组合，用
 * pinyin-pro 生成无声调拼音键，并输出 ESM 映射模块。
 *
 * 依赖：
 *   pinyin-pro（仅本脚本使用，Worker 运行时零依赖）。先在 city-gate 目录执行
 *   `npm install --no-save pinyin-pro`，或通过 PINYIN_PRO_PATH 指定 dist/index.js。
 *
 * 环境变量：
 *   XDB_PATH          本地 ip2region_v4.xdb（未设置时按 IP2REGION_VERSION 下载）
 *   XDB_V6_PATH       本地 ip2region_v6.xdb（可选，建议提供）
 *   IP2REGION_VERSION 未提供本地 xdb 时指定的 release tag（默认取最新）
 *   PINYIN_PRO_PATH   可选，pinyin-pro 的 dist/index.js 路径
 *   GEO_NAMES_OUT     可选，输出文件（默认 workers/usage-stats/src/geo-names.js）
 *
 * 用法：node scripts/update-usage-geo-names.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const XDB_PATH = process.env.XDB_PATH || '';
const XDB_V6_PATH = process.env.XDB_V6_PATH || '';
const PINYIN_PRO_PATH = process.env.PINYIN_PRO_PATH || '';
const OUT_FILE = process.env.GEO_NAMES_OUT || path.join(ROOT, 'workers', 'usage-stats', 'src', 'geo-names.js');
const GITHUB_OWNER = 'lionsoul2014';
const GITHUB_REPO = 'ip2region';

let pinyin = null;

function loadPinyin() {
  const candidates = [PINYIN_PRO_PATH, 'pinyin-pro'].filter(Boolean);
  for (const candidate of candidates) {
    try {
      pinyin = require(candidate).pinyin;
      return pinyin;
    } catch (error) {
      if (candidate === PINYIN_PRO_PATH) {
        console.error(`无法加载 PINYIN_PRO_PATH=${candidate}: ${error.message}`);
        process.exit(1);
      }
    }
  }
  console.error('缺少依赖 pinyin-pro：请先执行 `npm install --no-save pinyin-pro`，或设置 PINYIN_PRO_PATH。');
  process.exit(1);
}

async function downloadXdb(name, destDir) {
  let url;
  if (process.env.IP2REGION_VERSION) {
    const tag = process.env.IP2REGION_VERSION.startsWith('v')
      ? process.env.IP2REGION_VERSION
      : `v${process.env.IP2REGION_VERSION}`;
    url = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/raw/${tag}/data/${name}`;
  } else {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'usage-geo-names' },
    });
    if (!res.ok) throw new Error(`获取 ip2region 最新 release 失败: HTTP ${res.status}`);
    const release = await res.json();
    url = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/raw/${release.tag_name}/data/${name}`;
  }
  console.log(`下载 ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载 ${name} 失败: HTTP ${res.status}`);
  const file = path.join(destDir, name);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  return file;
}

/** 从 xdb 二进制中扫描全部中国（CN）省/市组合及出现次数。 */
function collectCnPairs(file) {
  const b = fs.readFileSync(file);
  const ver = b.readUInt16LE(0);
  const ipv = b.readUInt16LE(16);
  const isV6 = ver === 3 && ipv === 6;
  const idxSize = isV6 ? 38 : 14;
  const dataOff = isV6 ? 32 : 8;
  const set = new Map();
  for (let i = 0; i < 256; i++) for (let j = 0; j < 256; j++) {
    const vo = 256 + (i * 256 + j) * 8;
    const sPtr = b.readUInt32LE(vo);
    const ePtr = b.readUInt32LE(vo + 4);
    if (!sPtr || !ePtr || ePtr <= sPtr) continue;
    for (let p = sPtr; p + idxSize <= ePtr; p += idxSize) {
      const dLen = b.readUInt16LE(p + dataOff);
      const dPtr = b.readUInt32LE(p + dataOff + 2);
      if (!dLen) continue;
      const reg = b.subarray(dPtr, dPtr + dLen).toString('utf8').split('|');
      let country;
      let province;
      let city;
      if (reg.length >= 5 && /^[A-Za-z]{2}$/.test(reg[4])) {
        country = reg[0];
        province = reg[1];
        city = reg[2];
      } else {
        country = reg[0];
        province = reg[2];
        city = reg[3];
      }
      if (!(country === '中国' || /^CN$/i.test(country || ''))) continue;
      const key = province + '|' + city + '|' + country;
      set.set(key, (set.get(key) || 0) + 1);
    }
  }
  return set;
}

function collectAll(files) {
  const total = new Map();
  for (const file of files) {
    for (const [k, v] of collectCnPairs(file)) total.set(k, (total.get(k) || 0) + v);
  }
  const provinces = new Map();
  const provinceCity = new Map();
  for (const [k, n] of total) {
    const [prov, city] = k.split('|');
    if (!prov || prov === '0' || city === '0') continue;
    provinces.set(prov, (provinces.get(prov) || 0) + n);
    const pk = prov + '|' + city;
    provinceCity.set(pk, (provinceCity.get(pk) || 0) + n);
  }
  return { provinceCounts: [...provinces], pairs: [...provinceCity] };
}

const CJK = /[\u4e00-\u9fff]/;
const SUFFIXES = ['特别行政区', '自治州', '自治县', '自治区', '地区', '省', '市', '县', '区', '盟', '旗'];
const ETHNIC = /(壮族|回族|维吾尔|藏族|蒙古族|朝鲜族|哈萨克|柯尔克孜|傣族|彝族|苗族|侗族|布依族|土家族|景颇族|拉祜族|哈尼族|傈僳族|白族|羌族)$/;

function baseName(label) {
  let t = String(label || '').trim();
  if (!CJK.test(t)) return t;
  t = t.replace(ETHNIC, '');
  for (const sfx of SUFFIXES) {
    if (t.length > sfx.length && t.endsWith(sfx)) { t = t.slice(0, -sfx.length); break; }
  }
  return t;
}

function latinKey(value) {
  return String(value || '').trim().toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[’'`.\-\s·]/g, '')
    .replace(/[_\u3000]/g, '');
}

function pinyinKey(label) {
  const base = baseName(label);
  if (!CJK.test(base)) return latinKey(label);
  return pinyin(base, { toneType: 'none', type: 'array' }).join('').toLowerCase()
    .replace(/ü/g, 'v').replace(/[^a-z]/g, '');
}

function tidyLabel(label) {
  return String(label || '').trim().normalize('NFC');
}

// Prefer a full Chinese city name ending in 市 when several variants share a key.
function preferredCity(a, b) {
  if (!a) return b;
  if (!b) return a;
  const score = (s) => {
    let n = 0;
    if (/市$/.test(s)) n += 4;
    if (/[\u4e00-\u9fff]/.test(s)) n += 2;
    if (/省$/.test(s) || /特别行政区$/.test(s)) n += 1;
    return n;
  };
  const sa = score(a);
  const sb = score(b);
  if (sb > sa) return b;
  if (sb === sa) return a.length >= b.length ? a : b;
  return a;
}

function preferredRegion(a, b) {
  if (!a) return b;
  if (!b) return a;
  const pref = ['省', '特别行政区', '自治区'];
  const score = (s) => {
    let n = 0;
    if (pref.some((p) => s.endsWith(p))) n += 4;
    if (/[\u4e00-\u9fff]/.test(s)) n += 2;
    return n;
  };
  return score(b) > score(a) ? b : a;
}

function build(pairs, pinyin) {
  // --- Provinces -------------------------------------------------------------
  const PROVINCE_SPECIAL_KEYS = { '山西省': 'shanxi', '陕西省': 'shaanxi' };
  const PROVINCE_CN_ALIASES = {
    '广东': '广东省', '广西壮族自治区': '广西', '新疆维吾尔自治区': '新疆',
    '宁夏回族自治区': '宁夏', '西藏自治区': '西藏', '内蒙古自治区': '内蒙古',
    '香港': '香港特别行政区', '澳门': '澳门特别行政区', '台湾': '台湾省',
    '香港岛': '香港特别行政区', '澳门半岛': '澳门特别行政区',
  };
  const PROVINCE_EN_ALIASES = {
    'inner mongolia': '内蒙古', 'nei mongol': '内蒙古', neimenggu: '内蒙古',
    tibet: '西藏', xizang: '西藏',
    'hong kong': '香港特别行政区', hongkong: '香港特别行政区', xianggang: '香港特别行政区',
    macau: '澳门特别行政区', macao: '澳门特别行政区', aomen: '澳门特别行政区',
    shaanxi: '陕西省', shanxi: '山西省',
    guangxi: '广西', ningxia: '宁夏', xinjiang: '新疆',
  };

  const regionDisplay = new Map(); // regionKey -> canonical display
  function addProvince(key, display) {
    if (!key || !display) return;
    regionDisplay.set(key, preferredRegion(regionDisplay.get(key), display));
  }
  for (const row of pairs.provinceCounts) {
    const prov = row[0];
    if (!prov || prov === '0' || !CJK.test(prov)) continue;
    if (prov === '广州' || prov === '武汉') continue; // malformed xdb rows
    const display = PROVINCE_CN_ALIASES[prov] || prov;
    const key = PROVINCE_SPECIAL_KEYS[display] || pinyinKey(display);
    addProvince(key, display);
  }
  for (const [alias, display] of Object.entries(PROVINCE_CN_ALIASES)) {
    const key = PROVINCE_SPECIAL_KEYS[display] || pinyinKey(display);
    addProvince(key, display);
  }
  for (const [alias, display] of Object.entries(PROVINCE_EN_ALIASES)) {
    const key = PROVINCE_SPECIAL_KEYS[display] || pinyinKey(display);
    if (!regionDisplay.has(key)) addProvince(key, display);
  }

  const REGION_DISPLAY = Object.fromEntries(regionDisplay);
  const REGION_CN = {};
  for (const display of Object.values(REGION_DISPLAY)) REGION_CN[display] = display;
  for (const [alias, display] of Object.entries(PROVINCE_CN_ALIASES)) REGION_CN[alias] = display;
  for (const display of Object.values(REGION_DISPLAY)) {
    const base = baseName(display).replace(ETHNIC, '');
    if (base && base !== display && !REGION_CN[base]) REGION_CN[base] = display;
  }

  const REGION_EN = {};
  function mapRegionEn(latin, display) {
    const key = PROVINCE_SPECIAL_KEYS[display] || pinyinKey(display);
    if (!regionDisplay.has(key)) return;
    REGION_EN[latinKey(latin)] = key;
  }
  for (const display of Object.values(REGION_DISPLAY)) {
    mapRegionEn(latinKey(display), display);
    // pinyin alias always works, even for Shaanxi/Shanxi where spelling differs.
    const key = PROVINCE_SPECIAL_KEYS[display] || pinyinKey(display);
    REGION_EN[key] = key;
  }
  for (const [alias, display] of Object.entries(PROVINCE_EN_ALIASES)) {
    mapRegionEn(latinKey(alias), display);
  }

  // --- Cities ----------------------------------------------------------------
  // city display keyed by regionKey|cityKey and by Chinese label.
  const CITY_EN = {};
  const CITY_CN = {};
  const GLOBAL_CITY_EN = {};
  const CITY_SCOPED_DISPLAY = new Map(); // regionKey|cityKey -> canonical display
  const CITY_LABELS_BY_KEY = new Map();  // regionKey|cityKey -> Set of Chinese labels

  function cityRecord(regionKey, cityKey, display) {
    const full = `${regionKey}|${cityKey}`;
    const current = CITY_SCOPED_DISPLAY.get(full);
    const next = preferredCity(current, display);
    CITY_SCOPED_DISPLAY.set(full, next);
    let labels = CITY_LABELS_BY_KEY.get(full);
    if (!labels) { labels = new Set(); CITY_LABELS_BY_KEY.set(full, labels); }
    labels.add(display);
  }

  for (const [pairKey] of pairs.pairs) {
    const sep = pairKey.indexOf('|');
    if (sep === -1) continue;
    const prov = tidyLabel(pairKey.slice(0, sep));
    const city = tidyLabel(pairKey.slice(sep + 1));
    if (!prov || !city || prov === '0' || city === '0' || !CJK.test(prov)) continue;
    if (prov === '广州' || prov === '武汉') continue;
    const display = PROVINCE_CN_ALIASES[prov] || prov;
    const regionKey = PROVINCE_SPECIAL_KEYS[display] || pinyinKey(display);
    if (!regionDisplay.has(regionKey)) continue;
    if (CJK.test(city)) {
      const cityKey = pinyinKey(city);
      if (!cityKey) continue;
      cityRecord(regionKey, cityKey, city);
    } else {
      // Non-Chinese labels in the Chinese xdb column are stored as-is.
      const cityKey = latinKey(city);
      if (cityKey) CITY_EN[`${regionKey}|${cityKey}`] = city;
    }
  }

  const CITY_EN_ALIASES_BY_PROVINCE = {
    beijing: { jinrongjie: '北京市' },
    heilongjiang: { harbin: '哈尔滨市', haerbin: '哈尔滨市', mohe: '漠河' },
    shaanxi: { xian: '西安市', xiancity: '西安市' },
    xinjiang: { urumqi: '乌鲁木齐市', wulumuqi: '乌鲁木齐市', urumqicity: '乌鲁木齐市' },
    xizang: { lhasa: '拉萨市', lasa: '拉萨市' },
    neimenggu: { hohhot: '呼和浩特市', huhehaote: '呼和浩特市' },
    xianggang: { 'hong kong': '香港', hongkong: '香港' },
    aomen: { macau: '澳门', macao: '澳门', aomen: '澳门' },
    taiwan: {
      taipei: '台北市', taibei: '台北市', kaohsiung: '高雄市', gaoxiong: '高雄市',
      taichung: '台中市', taizhong: '台中市',
    },
  };

  // Merge the canonical scoped city displays into both Chinese and English maps.
  for (const [full, display] of CITY_SCOPED_DISPLAY) {
    const labels = CITY_LABELS_BY_KEY.get(full) || new Set([display]);
    for (const label of labels) {
      CITY_CN[label] = display;
      const base = baseName(label);
      if (base && base !== label) CITY_CN[base] = display;
    }
    const sep = full.indexOf('|');
    const regionKey = full.slice(0, sep);
    const cityKey = full.slice(sep + 1);
    if (!CITY_EN[full]) CITY_EN[full] = display;
    // Only expose a global English name when unambiguous across regions.
    const g = GLOBAL_CITY_EN[cityKey];
    GLOBAL_CITY_EN[cityKey] = g === undefined ? display : (g === display ? display : null);
  }

  for (const [regionKey, aliases] of Object.entries(CITY_EN_ALIASES_BY_PROVINCE)) {
    for (const [alias, display] of Object.entries(aliases)) {
      const cityKey = latinKey(alias);
      const full = `${regionKey}|${cityKey}`;
      const canonical = preferredCity(CITY_SCOPED_DISPLAY.get(full), display);
      CITY_SCOPED_DISPLAY.set(full, canonical);
      CITY_EN[full] = canonical;
      CITY_CN[display] = display;
      CITY_CN[baseName(display)] = display;
      const g = GLOBAL_CITY_EN[cityKey];
      GLOBAL_CITY_EN[cityKey] = g === undefined ? display : (g === display ? display : null);
    }
  }
  // Final pass: unify Chinese labels that point to the same display.
  for (const [label, display] of Object.entries(CITY_CN)) {
    const base = baseName(label);
    if (base && base !== label && !CITY_CN[base]) CITY_CN[base] = display;
  }

  const cleanGlobalCity = {};
  for (const [key, display] of Object.entries(GLOBAL_CITY_EN)) {
    if (display) cleanGlobalCity[key] = display;
  }

  return {
    REGION_DISPLAY,
    REGION_CN,
    REGION_EN,
    CITY_EN,
    CITY_CN,
    GLOBAL_CITY_EN: cleanGlobalCity,
  };
}

const HEADER = `// Offline normalization of Chinese/English province & city labels.
// Chinese labels follow the ip2region xdb style already stored in D1; English
// (Cloudflare) and Chinese labels map to the same display name so statistics
// merge both sources into a single bucket.
// Generated from ip2region v4/v6 xdb region strings + pinyin-pro; English keys
// are pinyin without tones (no spaces) plus standard romanisations (Harbin,
// Urumqi, Lhasa, Hohhot, Tibet, Hong Kong, Macao ...). Regenerate with
// scripts/update-usage-geo-names.js.
`;

const RUNTIME = `
function clean(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  return text === '0' ? '' : text;
}

function latinKey(value) {
  return String(value).trim().toLowerCase()
    .normalize('NFKD').replace(/[\\u0300-\\u036f]/g, '')
    .replace(/[\\u2019'\\u0060.\\-\\s\\u00b7]/g, '');
}

function hasCjk(value) {
  return /[\\u4e00-\\u9fff]/.test(value);
}

/** Return a canonical region display name for a Chinese or English label. */
export function normalizeRegionLabel(value) {
  const text = clean(value);
  if (!text) return text;
  if (hasCjk(text)) return REGION_CN[text] || text;
  const key = latinKey(text);
  const regionKey = REGION_EN[key];
  if (regionKey && REGION_DISPLAY[regionKey]) return REGION_DISPLAY[regionKey];
  return text;
}

/** Return the canonical region key used to disambiguate city names. */
export function regionKeyOf(value) {
  const text = clean(value);
  if (!text) return '';
  const display = hasCjk(text) ? (REGION_CN[text] || text) : normalizeRegionLabel(text);
  for (const [key, name] of Object.entries(REGION_DISPLAY)) {
    if (name === display) return key;
  }
  if (hasCjk(text)) return '';
  return REGION_EN[latinKey(text)] || '';
}

/**
 * Return a canonical city display name for a Chinese or English label.
 * Province scoping disambiguates pinyin collisions (Suzhou: Jiangsu vs Anhui).
 */
export function normalizeCityLabel(region, value) {
  const text = clean(value);
  if (!text) return text;
  if (hasCjk(text)) return CITY_CN[text] || text;
  const cityKey = latinKey(text);
  const regionKey = regionKeyOf(region);
  if (regionKey) {
    const scoped = CITY_EN[regionKey + '|' + cityKey];
    if (scoped) return scoped;
  }
  const global = GLOBAL_CITY_EN[cityKey];
  return global || text;
}
`;

async function main() {
  loadPinyin();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-geo-names-'));
  try {
    let v4 = XDB_PATH;
    let v6 = XDB_V6_PATH;
    if (!v4) v4 = await downloadXdb('ip2region_v4.xdb', tmpDir);
    if (!v6) v6 = await downloadXdb('ip2region_v6.xdb', tmpDir);
    if (!fs.existsSync(v4)) throw new Error(`XDB_PATH 不存在: ${v4}`);
    const files = [v4];
    if (v6 && fs.existsSync(v6)) files.push(v6);
    else console.warn('未提供 IPv6 xdb，仅使用 IPv4 数据');

    const pairs = collectAll(files);
    console.log('provinces', pairs.provinceCounts.length, 'pairs', pairs.pairs.length);

    const out = build(pairs, pinyin);
    const content = HEADER + '\nconst DATA = ' + JSON.stringify(out, null, 1) + ';\n' +
      '\nconst { REGION_DISPLAY, REGION_CN, REGION_EN, CITY_EN, CITY_CN, GLOBAL_CITY_EN } = DATA;\n' +
      RUNTIME;

    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    const existed = fs.existsSync(OUT_FILE);
    let changed = true;
    if (existed) changed = fs.readFileSync(OUT_FILE, 'utf8') !== content;
    if (changed) fs.writeFileSync(OUT_FILE, content, 'utf8');
    console.log(changed ? `已写入 ${path.relative(ROOT, OUT_FILE)} (${Buffer.byteLength(content)} bytes)` : '输出无变化');
    console.log('regions CN', Object.keys(out.REGION_CN).length, 'regions EN', Object.keys(out.REGION_EN).length,
      'cities EN', Object.keys(out.CITY_EN).length, 'cities CN', Object.keys(out.CITY_CN).length,
      'global EN', Object.keys(out.GLOBAL_CITY_EN).length);
  } finally {
    if (tmpDir.startsWith(os.tmpdir())) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
