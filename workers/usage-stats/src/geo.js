// Offline IP geolocation for usage-stats reports.
// CN IPv4/IPv6 addresses prefer the bundled ip2region xdb; overseas, private,
// or missing-xdb cases fall back to Cloudflare request.cf. The xdb files are
// loaded once per isolate from the optional GEO_KV binding and cached in
// memory (the ~37 MB IPv6 xdb is stored as two KV chunks). No external HTTP
// lookup is performed and IPs never leave the Worker for this.
//
// IPv6 xdb index ranges are much coarser than IPv4 (many carrier blocks are
// /18-/36 and are registered to the carrier HQ, e.g. almost all of China
// Telecom/Unicom/Mobile IPv6 space resolves to Beijing). Only ranges at /48
// or longer are specific enough for city-level results; shorter ranges fall
// back to Cloudflare request.cf instead.

import { sanitizeText } from './validation.js';

// Minimum IPv6 xdb range prefix length (leading bits) trusted for city-level
// resolution. /48 is the conventional end-site allocation size.
export const IPV6_MIN_CITY_PREFIX = 48;

const HEADER_INFO_LENGTH = 256;
const VECTOR_INDEX_COLS = 256;
const VECTOR_INDEX_ROWS = 256;
const VECTOR_INDEX_SIZE = 8;
const VECTOR_INDEX_LENGTH = VECTOR_INDEX_COLS * VECTOR_INDEX_ROWS * VECTOR_INDEX_SIZE;
const XDB_V4_KEY = 'ip2region_v4.xdb';
// KV single value limit is 25 MiB; the ~37 MB IPv6 xdb is split across two keys.
const XDB_V6_KEYS = ['ip2region_v6_part1', 'ip2region_v6_part2'];
const XDB_V4_INDEX_SIZE = 14; // start_ip(4) + end_ip(4) + data_len(2) + data_ptr(4)
const XDB_V6_INDEX_SIZE = 38; // start_ip(16) + end_ip(16) + data_len(2) + data_ptr(4)
const EMPTY_VALUE = '0';

let searcherV4 = null;
let searcherV6 = null;
let loadingV4 = null;
let loadingV6 = null;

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

const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;

/**
 * Parse an IPv6 address (with optional :: compression and embedded dotted IPv4
 * tail) into 16 big-endian bytes; returns null for anything invalid.
 */
export function parseIPv6(ip) {
  if (typeof ip !== 'string') return null;
  let text = ip.trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (!text.includes(':') || text.length > 45) return null;

  if (text.includes('.')) {
    const lastColon = text.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4 = parseIPv4(text.slice(lastColon + 1));
    if (!v4) return null;
    const high = ((v4[0] << 8) | v4[1]).toString(16);
    const low = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const doubleColon = text.split('::');
  if (doubleColon.length > 2) return null;
  let groups;
  if (doubleColon.length === 2) {
    const left = doubleColon[0] ? doubleColon[0].split(':') : [];
    const right = doubleColon[1] ? doubleColon[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill('0'), ...right];
  } else {
    groups = text.split(':');
    if (groups.length !== 8) return null;
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!HEX_GROUP_RE.test(groups[i])) return null;
    const value = parseInt(groups[i], 16);
    bytes[i * 2] = (value >> 8) & 0xff;
    bytes[i * 2 + 1] = value & 0xff;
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
 * Public IPv6 only: global unicast 2000::/3 excluding documentation ranges.
 * Loopback (::1), unspecified (::), ULA (fc00::/7), link-local (fe80::/10) and
 * multicast (ff00::/8) all fail the global-unicast check.
 */
export function isPublicIpv6(ip) {
  const bytes = parseIPv6(ip);
  if (!bytes) return false;
  if ((bytes[0] & 0xe0) !== 0x20) return false;
  // 2001:db8::/32 documentation
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return false;
  // 2001:2::/48 benchmarking
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x02) return false;
  // 2001:10::/28 ORCHID / 2001:20::/28 ORCHIDv2 are not routable addresses
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && (bytes[2] & 0xff) === 0x00 && (bytes[3] & 0xf0) === 0x10) return false;
  return true;
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('xdb data must be binary');
}

function readU16LE(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes, offset) {
  return (
    bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)
  ) >>> 0;
}

/**
 * In-memory ip2region xdb v3/v2 searcher (IPv4 and IPv6), ported from the
 * official JavaScript binding without any fs dependency.
 *
 * `xdb` may be one buffer or an array of chunks (the IPv6 xdb is kept as two
 * KV chunks to avoid a transient 2x concatenation buffer). Reads that cross a
 * chunk boundary are copied into a small temporary array.
 */
export class Searcher {
  constructor(xdb) {
    const raw = Array.isArray(xdb) ? xdb : [xdb];
    const chunks = raw.map(toBytes).filter((chunk) => chunk.byteLength > 0);
    let total = 0;
    const offsets = [];
    for (const chunk of chunks) {
      offsets.push(total);
      total += chunk.byteLength;
    }
    if (total < HEADER_INFO_LENGTH + VECTOR_INDEX_LENGTH) {
      throw new Error('xdb file too small');
    }
    this.chunks = chunks;
    this.chunkOffsets = offsets;
    this.byteLength = total;

    const header = this._read(0, 18);
    const headerVersion = readU16LE(header, 0);
    if (headerVersion === 2) {
      this.version = 4;
    } else if (headerVersion === 3) {
      const ipVersion = readU16LE(header, 16);
      if (ipVersion === 4) this.version = 4;
      else if (ipVersion === 6) this.version = 6;
      else throw new Error(`unsupported xdb ip version: ${ipVersion}`);
    } else {
      throw new Error(`unsupported xdb structure: ${headerVersion}`);
    }
    this.indexSize = this.version === 6 ? XDB_V6_INDEX_SIZE : XDB_V4_INDEX_SIZE;
  }

  /** Read `length` bytes at `offset`, copying only when it spans chunks. */
  _read(offset, length) {
    if (length <= 0) return new Uint8Array(0);
    if (offset < 0 || offset + length > this.byteLength) return null;
    if (this.chunks.length === 1) return this.chunks[0].subarray(offset, offset + length);
    // Find the chunk that contains `offset` (largest chunkOffset <= offset).
    let lo = 0;
    let hi = this.chunks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.chunkOffsets[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    const out = new Uint8Array(length);
    let written = 0;
    let pos = offset;
    let index = lo;
    while (written < length && index < this.chunks.length) {
      const chunk = this.chunks[index];
      const local = pos - this.chunkOffsets[index];
      const take = Math.min(length - written, chunk.byteLength - local);
      if (take <= 0) {
        index += 1;
        continue;
      }
      out.set(chunk.subarray(local, local + take), written);
      written += take;
      pos += take;
      index += 1;
    }
    return written === length ? out : null;
  }

  _compareIp(ipBytes, entry, ipOffset) {
    if (this.version === 4) {
      // IPv4 entries store IPs little-endian; input bytes are big-endian.
      let j = ipOffset + 3;
      for (let i = 0; i < 4; i++, j--) {
        const a = ipBytes[i];
        const b = entry[j];
        if (a !== b) return a < b ? -1 : 1;
      }
      return 0;
    }
    // IPv6 entries store big-endian bytes in network order.
    for (let i = 0; i < 16; i++) {
      const a = ipBytes[i];
      const b = entry[ipOffset + i];
      if (a !== b) return a < b ? -1 : 1;
    }
    return 0;
  }

  _search(ipBytes) {
    const ipLength = ipBytes.length;
    const dataOffset = ipLength * 2;
    const vectorIndex = ipBytes[0] * VECTOR_INDEX_COLS * VECTOR_INDEX_SIZE + ipBytes[1] * VECTOR_INDEX_SIZE;
    const vector = this._read(HEADER_INFO_LENGTH + vectorIndex, 8);
    if (!vector) return { region: '', prefixLength: 0 };
    const sPtr = readU32LE(vector, 0);
    const ePtr = readU32LE(vector, 4);
    if (sPtr === 0 || ePtr === 0 || ePtr <= sPtr) return { region: '', prefixLength: 0 };
    const count = Math.floor((ePtr - sPtr) / this.indexSize);
    if (count <= 0) return { region: '', prefixLength: 0 };

    let l = 0;
    let h = count - 1;
    let dLen = 0;
    let dPtr = 0;
    let prefixLength = 0;
    while (l <= h) {
      const m = (l + h) >> 1;
      const entry = this._read(sPtr + m * this.indexSize, this.indexSize);
      if (!entry) break;
      if (this._compareIp(ipBytes, entry, 0) < 0) {
        h = m - 1;
      } else if (this._compareIp(ipBytes, entry, ipLength) > 0) {
        l = m + 1;
      } else {
        dLen = readU16LE(entry, dataOffset);
        dPtr = readU32LE(entry, dataOffset + 2);
        prefixLength = rangePrefixLength(entry, ipLength);
        break;
      }
    }
    if (dLen === 0) return { region: '', prefixLength: 0 };
    const data = this._read(dPtr, dLen);
    if (!data) return { region: '', prefixLength: 0 };
    return { region: new TextDecoder().decode(data), prefixLength };
  }

  /** @returns {string} region string, or '' when the address has no segment. */
  searchIPv4(ip) {
    if (this.version !== 4) return '';
    const bytes = parseIPv4(ip);
    return bytes ? this._search(bytes).region : '';
  }

  /** @returns {string} region string, or '' when the address has no segment. */
  searchIPv6(ip) {
    if (this.version !== 6) return '';
    const bytes = parseIPv6(ip);
    return bytes ? this._search(bytes).region : '';
  }

  /** Search an IPv4 or IPv6 address according to the xdb's IP version. */
  search(ip) {
    if (typeof ip === 'string' && ip.includes(':')) return this.searchIPv6(ip);
    return this.searchIPv4(ip);
  }

  /**
   * Like search(), but also reports the matched index range's prefix length
   * (number of leading bits shared by the range start and end). IPv6 ranges
   * shorter than IPV6_MIN_CITY_PREFIX are too coarse for city-level geo.
   */
  searchRange(ip) {
    const isV6 = typeof ip === 'string' && ip.includes(':');
    if (isV6 && this.version !== 6) return { region: '', prefixLength: 0 };
    if (!isV6 && this.version !== 4) return { region: '', prefixLength: 0 };
    const bytes = isV6 ? parseIPv6(ip) : parseIPv4(ip);
    if (!bytes) return { region: '', prefixLength: 0 };
    return this._search(bytes);
  }
}

/** Number of leading bits shared by the entry's start and end IP. */
function rangePrefixLength(entry, ipLength) {
  let bits = 0;
  for (let i = 0; i < ipLength; i++) {
    const startByte = ipLength === 4 ? entry[3 - i] : entry[i];
    const endByte = ipLength === 4 ? entry[7 - i] : entry[ipLength + i];
    const diff = startByte ^ endByte;
    if (diff === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(diff) - 24;
    break;
  }
  return bits;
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
  searcherV6 = null;
  loadingV4 = null;
  loadingV6 = null;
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
    const reset = () => {
      if (loadingV4 === pending) loadingV4 = null;
    };
    pending.then(reset, reset);
  }
  try {
    return await loadingV4;
  } catch (error) {
    console.warn('[usage-stats] ip2region xdb load failed', error && error.message ? error.message : error);
    return null;
  }
}

async function loadSearcherV6(env) {
  if (searcherV6) return searcherV6;
  const kv = env && env.GEO_KV;
  if (!kv || typeof kv.get !== 'function') return null;
  if (!loadingV6) {
    const pending = (async () => {
      const parts = await Promise.all(XDB_V6_KEYS.map((key) => kv.get(key, 'arrayBuffer')));
      if (parts.some((part) => !part)) throw new Error('KV v6 xdb parts missing');
      const chunks = parts.map((part) => new Uint8Array(part));
      if (!searcherV6) searcherV6 = new Searcher(chunks);
      return searcherV6;
    })();
    loadingV6 = pending;
    const reset = () => {
      if (loadingV6 === pending) loadingV6 = null;
    };
    pending.then(reset, reset);
  }
  try {
    return await loadingV6;
  } catch (error) {
    console.warn('[usage-stats] ip2region v6 xdb load failed', error && error.message ? error.message : error);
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
 * @param {string|undefined} clientIpv4 untrusted public IPv4 reported by the client
 * @returns {Promise<{country:string,region:string,city:string,isp:string,source:string,ip:string,updated_at:number}>}
 */
export async function resolveGeo(env, connection, cf, clientIpv4) {
  const now = Date.now();
  const observedIp = normalizeLookupIp((connection && (connection.original_ip || connection.ip)) || '');
  const hintIp = normalizeLookupIp(clientIpv4 || '');
  // The connection address is preferred whenever it is a public IPv4. When
  // the Worker only sees IPv6/private addresses, fall back to the client's
  // self-reported public IPv4 as an untrusted lookup hint.
  const ip = isPublicIpv4(observedIp) ? observedIp : (isPublicIpv4(hintIp) ? hintIp : observedIp);
  try {
    if (geoEnabled(env)) {
      let searcher = null;
      const isV6 = isPublicIpv6(ip);
      if (isPublicIpv4(ip)) searcher = await loadSearcherV4(env);
      else if (isV6) searcher = await loadSearcherV6(env);
      if (searcher) {
        const found = searcher.searchRange(ip);
        // A short IPv6 range is a carrier-wide block: its city is the carrier
        // HQ, not the user, so fall back to request.cf instead.
        const cityTrusted = !isV6 || found.prefixLength >= IPV6_MIN_CITY_PREFIX;
        const parsed = parseRegionString(found.region);
        if (cityTrusted && parsed.isChina && parsed.city) {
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
 * Shared xdb-only lookup used by the offline backfill script. Accepts a single
 * Searcher or an array of searchers (IPv4 and IPv6 xdb). Returns null unless
 * the IP maps to a CN city in the xdb.
 */
export function lookupXdbRegion(searchers, rawIp) {
  const ip = normalizeLookupIp(rawIp);
  if (!ip) return null;
  const isV6 = ip.includes(':');
  if (isV6 ? !isPublicIpv6(ip) : !isPublicIpv4(ip)) return null;
  const list = Array.isArray(searchers) ? searchers : [searchers];
  for (const searcher of list) {
    if (!searcher) continue;
    if (isV6 && searcher.version !== 6) continue;
    if (!isV6 && searcher.version !== 4) continue;
    const found = searcher.searchRange(ip);
    if (isV6 && found.prefixLength < IPV6_MIN_CITY_PREFIX) continue;
    const parsed = parseRegionString(found.region);
    if (!parsed.isChina || !parsed.city) continue;
    return {
      ip,
      country: sanitizeText(parsed.country, 16),
      region: sanitizeText(parsed.region, 64),
      city: sanitizeText(parsed.city, 64),
      isp: sanitizeText(parsed.isp, 64),
    };
  }
  return null;
}
