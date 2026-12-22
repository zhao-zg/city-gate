// Offline IP geolocation for usage-stats reports.
// CN IPv4 addresses prefer the bundled ip2region xdb; overseas, private, IPv6
// or missing-xdb cases fall back to Cloudflare request.cf. The xdb is loaded
// once per isolate from the optional GEO_KV binding and cached in memory.
// No external HTTP lookup is performed and IPs never leave the Worker for this.

import { sanitizeText } from './validation.js';

const HEADER_INFO_LENGTH = 256;
const VECTOR_INDEX_COLS = 256;
const VECTOR_INDEX_ROWS = 256;
const VECTOR_INDEX_SIZE = 8;
const VECTOR_INDEX_LENGTH = VECTOR_INDEX_COLS * VECTOR_INDEX_ROWS * VECTOR_INDEX_SIZE;
const XDB_V4_KEY = 'ip2region_v4.xdb';
const EMPTY_VALUE = '0';

let searcherV4 = null;
let loadingV4 = null;

function cleanPart(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  return text === '' || text === EMPTY_VALUE ? '' : text;
}

function countryCode(value) {
  const text = cleanPart(value);
  return /^[A-Za-z]{2}$/.test(text) ? text.toUpperCase() : text;
}

/** Parse a plain IPv4 address into bytes; returns null for anything else. */
export function parseIPv4(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.', 4);
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    const value = Number(parts[i]);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

/**
 * Normalize an address for lookup: strip quotes/brackets/ports and unwrap
 * IPv4-mapped IPv6 (::ffff:1.2.3.4) to IPv4.
 */
export function normalizeLookupIp(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim().replace(/^"+|"+$/g, '');
  if (!text || text.length > 64) return '';
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close === -1) return '';
    text = text.slice(1, close);
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(text)) {
    text = text.slice(0, text.lastIndexOf(':'));
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text);
  if (mapped) return mapped[1];
  return text.toLowerCase();
}

/** Public IPv4 only; skip private, loopback, link-local, documentation and reserved ranges. */
export function isPublicIpv4(ip) {
  const bytes = parseIPv4(ip);
  if (!bytes) return false;
  const [a, b, c] = bytes;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

/**
 * In-memory ip2region xdb v3/v2 (IPv4) searcher, ported from the official
 * JavaScript binding without any fs dependency.
 */
export class Searcher {
  constructor(xdb) {
    const bytes = xdb instanceof Uint8Array ? xdb : new Uint8Array(xdb);
    if (bytes.byteLength < HEADER_INFO_LENGTH + VECTOR_INDEX_LENGTH) {
      throw new Error('xdb file too small');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerVersion = view.getUint16(0, true);
    if (headerVersion === 2) {
      this.version = 4;
    } else if (headerVersion === 3) {
      const ipVersion = view.getUint16(16, true);
      if (ipVersion !== 4) throw new Error(`unsupported xdb ip version: ${ipVersion}`);
      this.version = 4;
    } else {
      throw new Error(`unsupported xdb structure: ${headerVersion}`);
    }
    this.buf = bytes;
    this.view = view;
    this.indexSize = 14; // start_ip(4) + end_ip(4) + data_len(2) + data_ptr(4)
  }

  _compare(ipBytes, entryOffset, ipOffset) {
    // IPv4 entries are stored little-endian; input bytes are big-endian.
    let j = entryOffset + ipOffset + 3;
    for (let i = 0; i < 4; i++, j--) {
      const a = ipBytes[i];
      const b = this.buf[j];
      if (a < b) return -1;
      if (a > b) return 1;
    }
    return 0;
  }

  /** @returns {string} region string, or '' when the address has no segment. */
  searchIPv4(ip) {
    const bytes = parseIPv4(ip);
    if (!bytes) return '';
    const buf = this.buf;
    const view = this.view;
    const indexSize = this.indexSize;
    const il0 = bytes[0];
    const il1 = bytes[1];
    const idx = il0 * VECTOR_INDEX_COLS * VECTOR_INDEX_SIZE + il1 * VECTOR_INDEX_SIZE;
    const vectorOffset = HEADER_INFO_LENGTH + idx;
    if (vectorOffset + 8 > buf.byteLength) return '';
    const sPtr = view.getUint32(vectorOffset, true);
    const ePtr = view.getUint32(vectorOffset + 4, true);
    if (sPtr === 0 || ePtr === 0 || ePtr <= sPtr) return '';
    const count = Math.floor((ePtr - sPtr) / indexSize);
    if (count <= 0) return '';

    let l = 0;
    let h = count - 1;
    let dLen = 0;
    let dPtr = 0;
    while (l <= h) {
      const m = (l + h) >> 1;
      const p = sPtr + m * indexSize;
      if (p + indexSize > buf.byteLength) break;
      if (this._compare(bytes, p, 0) < 0) {
        h = m - 1;
      } else if (this._compare(bytes, p, 4) > 0) {
        l = m + 1;
      } else {
        dLen = view.getUint16(p + 8, true);
        dPtr = view.getUint32(p + 10, true);
        break;
      }
    }
    if (dLen === 0 || dPtr + dLen > buf.byteLength) return '';
    return new TextDecoder().decode(buf.subarray(dPtr, dPtr + dLen));
  }

  search(ip) {
    return this.searchIPv4(ip);
  }
}

/**
 * Parse an ip2region region string.
 * v3: Country|Province|City|ISP|iso-alpha2-code (e.g. 中国|浙江省|杭州市|电信|CN)
 * v2: Country|Area|Province|City|ISP
 */
export function parseRegionString(region) {
  const empty = { country: '', region: '', city: '', isp: '', countryCode: '', isChina: false };
  if (typeof region !== 'string' || !region) return empty;
  const parts = region.split('|');
  let country;
  let province;
  let city;
  let isp;
  let code = '';
  const codePart = cleanPart(parts[4]);
  if (parts.length >= 5 && /^[A-Za-z]{2}$/.test(codePart)) {
    country = cleanPart(parts[0]);
    province = cleanPart(parts[1]);
    city = cleanPart(parts[2]);
    isp = cleanPart(parts[3]);
    code = codePart.toUpperCase();
  } else {
    country = cleanPart(parts[0]);
    province = cleanPart(parts[2]);
    city = cleanPart(parts[3]);
    isp = cleanPart(parts[4]);
  }
  const isChina = country === '中国' || code === 'CN' || country.toUpperCase() === 'CN';
  let iso = '';
  if (code && /^[A-Z]{2}$/.test(code)) iso = code;
  else if (isChina) iso = 'CN';
  else if (/^[A-Za-z]{2}$/.test(country)) iso = country.toUpperCase();
  else iso = country;
  return {
    country: iso,
    region: province,
    city,
    isp,
    countryCode: code,
    isChina,
  };
}

export function geoEnabled(env) {
  const raw = env && env.GEO_ENABLED;
  if (raw === undefined || raw === null || raw === '') return true;
  if (raw === false || raw === 0) return false;
  const text = String(raw).trim().toLowerCase();
  return text !== '0' && text !== 'false' && text !== 'off';
}

/** Export exists so unit tests can isolate KV caches between cases. */
export function resetGeoCache() {
  searcherV4 = null;
  loadingV4 = null;
}

async function loadSearcherV4(env) {
  if (searcherV4) return searcherV4;
  const kv = env && env.GEO_KV;
  if (!kv || typeof kv.get !== 'function') return null;
  if (!loadingV4) {
    const pending = (async () => {
      const raw = await kv.get(XDB_V4_KEY, 'arrayBuffer');
      if (!raw) throw new Error(`KV key missing: ${XDB_V4_KEY}`);
      if (!searcherV4) searcherV4 = new Searcher(raw);
      return searcherV4;
    })();
    loadingV4 = pending;
    const clear = () => {
      if (loadingV4 === pending) loadingV4 = null;
    };
    pending.then(clear, clear);
  }
  try {
    return await loadingV4;
  } catch (error) {
    console.warn('[usage-stats] ip2region xdb load failed', error && error.message ? error.message : error);
    return null;
  }
}

function cfFallback(cf, ip, now) {
  const raw = cf || {};
  return {
    country: sanitizeText(countryCode(raw.country), 16),
    region: sanitizeText(cleanPart(raw.region), 64),
    city: sanitizeText(cleanPart(raw.city), 64),
    isp: '',
    source: 'cf',
    ip: ip ? sanitizeText(ip, 64) : '',
    updated_at: now,
  };
}

/**
 * Resolve report geo fields. Never throws; all failures end in the Cloudflare
 * request.cf fallback so report ingestion is never blocked by geo lookup.
 *
 * @param {object} env Worker env (GEO_KV optional, GEO_ENABLED optional)
 * @param {{ ip?: string, original_ip?: string|null }|undefined} connection
 * @param {object|undefined} cf request.cf
 * @returns {Promise<{country:string,region:string,city:string,isp:string,source:string,ip:string,updated_at:number}>}
 */
export async function resolveGeo(env, connection, cf) {
  const now = Date.now();
  const ip = normalizeLookupIp((connection && (connection.original_ip || connection.ip)) || '');
  try {
    if (geoEnabled(env) && isPublicIpv4(ip)) {
      const searcher = await loadSearcherV4(env);
      if (searcher) {
        const parsed = parseRegionString(searcher.searchIPv4(ip));
        if (parsed.isChina && parsed.city) {
          return {
            country: sanitizeText(parsed.country, 16),
            region: sanitizeText(parsed.region, 64),
            city: sanitizeText(parsed.city, 64),
            isp: sanitizeText(parsed.isp, 64),
            source: 'ip2region',
            ip: sanitizeText(ip, 64),
            updated_at: now,
          };
        }
      }
    }
  } catch (error) {
    console.warn('[usage-stats] geo lookup failed', error && error.message ? error.message : error);
  }
  return cfFallback(cf, ip, now);
}

/**
 * Shared xdb-only lookup used by the offline backfill script. Returns null
 * unless the IP maps to a CN city in the xdb.
 */
export function lookupXdbRegion(searcher, rawIp) {
  const ip = normalizeLookupIp(rawIp);
  if (!isPublicIpv4(ip) || !searcher) return null;
  const parsed = parseRegionString(searcher.searchIPv4(ip));
  if (!parsed.isChina || !parsed.city) return null;
  return {
    ip,
    country: sanitizeText(parsed.country, 16),
    region: sanitizeText(parsed.region, 64),
    city: sanitizeText(parsed.city, 64),
    isp: sanitizeText(parsed.isp, 64),
  };
}
