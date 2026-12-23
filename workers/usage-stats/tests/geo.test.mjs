import test from 'node:test';
import assert from 'node:assert/strict';
import {
  Searcher,
  geoEnabled,
  isPublicIpv4,
  isPublicIpv6,
  lookupXdbRegion,
  normalizeLookupIp,
  parseIPv4,
  parseIPv6,
  parseRegionString,
  resetGeoCache,
  resolveGeo,
} from '../src/geo.js';

const HEADER = 256;
const VECTOR = 256 * 256 * 8;
const ENTRY = 14;

/** Build a minimal v3 IPv4 xdb with a single CIDR entry per region string. */
function buildXdb(entries) {
  const dataParts = [];
  let dataOffset = HEADER + VECTOR + entries.length * ENTRY;
  const dataBytes = [];
  const encoded = entries.map(({ region }) => {
    const bytes = new TextEncoder().encode(region);
    const ptr = dataOffset;
    dataOffset += bytes.byteLength;
    dataBytes.push(bytes);
    return { ptr, len: bytes.byteLength };
  });
  const total = HEADER + VECTOR + entries.length * ENTRY + dataOffset - (HEADER + VECTOR + entries.length * ENTRY);
  const buffer = new ArrayBuffer(total);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setUint16(0, 3, true);
  view.setUint16(16, 4, true);

  const indexStart = HEADER + VECTOR;
  const firstByPrefix = new Map();
  entries.forEach((entry, index) => {
    const p = indexStart + index * ENTRY;
    view.setUint32(p, (entry.start[0] << 24) | (entry.start[1] << 16) | (entry.start[2] << 8) | entry.start[3], true);
    view.setUint32(p + 4, (entry.end[0] << 24) | (entry.end[1] << 16) | (entry.end[2] << 8) | entry.end[3], true);
    view.setUint16(p + 8, encoded[index].len, true);
    view.setUint32(p + 10, encoded[index].ptr, true);
    const key = (entry.start[0] << 8) | entry.start[1];
    let range = firstByPrefix.get(key);
    if (!range) {
      range = { start: p, end: p + ENTRY };
      firstByPrefix.set(key, range);
    } else {
      range.end = p + ENTRY;
    }
    dataParts.push(encoded[index]);
  });
  // Fill data region
  dataBytes.forEach((part, index) => {
    bytes.set(part, encoded[index].ptr);
  });
  for (const [key, range] of firstByPrefix) {
    const il0 = key >> 8;
    const il1 = key & 0xff;
    const vectorOffset = HEADER + il0 * 256 * 8 + il1 * 8;
    view.setUint32(vectorOffset, range.start, true);
    view.setUint32(vectorOffset + 4, range.end, true);
  }
  return buffer;
}

const CN_IP = '113.118.113.77';
const CN_REGION = '中国|广东省|深圳市|电信|CN';
const US_IP = '8.8.8.8';
const US_REGION = 'United States|California|San Jose|Google|US';

function sampleXdb() {
  return buildXdb([
    { start: [113, 118, 113, 0], end: [113, 118, 113, 255], region: CN_REGION },
    { start: [8, 8, 8, 0], end: [8, 8, 8, 255], region: US_REGION },
  ]);
}

const ENTRY6 = 38;
const CN_V6_IP = '240e:3b7:100::1';
// A /48 end-site allocation: the smallest prefix trusted for IPv6 city results.
const CN_V6_START = [0x24, 0x0e, 0x03, 0xb7, 0x01, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const CN_V6_END = [0x24, 0x0e, 0x03, 0xb7, 0x01, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const WIDE_V6_IP = '240e:3b8:100::1';
const WIDE_V6_START = [0x24, 0x0e, 0x03, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const WIDE_V6_END = [0x24, 0x0e, 0x03, 0xb8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

/** Build a minimal v3 IPv6 xdb (16-byte big-endian index entries). */
function buildXdbV6(entries) {
  let dataOffset = HEADER + VECTOR + entries.length * ENTRY6;
  const encoded = entries.map(({ region }) => {
    const bytes = new TextEncoder().encode(region);
    const ptr = dataOffset;
    dataOffset += bytes.byteLength;
    return { ptr, len: bytes.byteLength, bytes };
  });
  const buffer = new ArrayBuffer(dataOffset);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  view.setUint16(0, 3, true);
  view.setUint16(16, 6, true);

  const indexStart = HEADER + VECTOR;
  const firstByPrefix = new Map();
  entries.forEach((entry, index) => {
    const p = indexStart + index * ENTRY6;
    bytes.set(entry.start, p);
    bytes.set(entry.end, p + 16);
    view.setUint16(p + 32, encoded[index].len, true);
    view.setUint32(p + 34, encoded[index].ptr, true);
    const key = (entry.start[0] << 8) | entry.start[1];
    let range = firstByPrefix.get(key);
    if (!range) {
      range = { start: p, end: p + ENTRY6 };
      firstByPrefix.set(key, range);
    } else {
      range.end = p + ENTRY6;
    }
    bytes.set(encoded[index].bytes, encoded[index].ptr);
  });
  for (const [key, range] of firstByPrefix) {
    const il0 = key >> 8;
    const il1 = key & 0xff;
    const vectorOffset = HEADER + il0 * 256 * 8 + il1 * 8;
    view.setUint32(vectorOffset, range.start, true);
    view.setUint32(vectorOffset + 4, range.end, true);
  }
  return buffer;
}

function sampleXdbV6() {
  return buildXdbV6([
    { start: CN_V6_START, end: CN_V6_END, region: CN_REGION },
  ]);
}

function wideXdbV6() {
  return buildXdbV6([
    { start: CN_V6_START, end: CN_V6_END, region: CN_REGION },
    { start: WIDE_V6_START, end: WIDE_V6_END, region: CN_REGION },
  ]);
}

function fakeKv(xdb, onGet, v6Parts = null) {
  return {
    async get(key, type) {
      if (onGet) onGet(key, type);
      if (key === 'ip2region_v4.xdb') return xdb ? xdb.slice(0) : null;
      if (v6Parts && key === 'ip2region_v6_part1') return v6Parts[0];
      if (v6Parts && key === 'ip2region_v6_part2') return v6Parts[1];
      return null;
    },
  };
}

test('parseIPv4 / normalizeLookupIp / isPublicIpv4 handle common forms', () => {
  assert.deepEqual(Array.from(parseIPv4('1.2.3.4')), [1, 2, 3, 4]);
  assert.equal(parseIPv4('1.2.3'), null);
  assert.equal(parseIPv4('1.2.3.256'), null);
  assert.equal(parseIPv4('1.2.3.x'), null);
  assert.equal(parseIPv4(null), null);

  assert.equal(normalizeLookupIp('"203.0.113.10"'), '203.0.113.10');
  assert.equal(normalizeLookupIp('203.0.113.10:443'), '203.0.113.10');
  assert.equal(normalizeLookupIp('[2001:db8::1]:8080'), '2001:db8::1');
  assert.equal(normalizeLookupIp('::ffff:113.118.113.77'), '113.118.113.77');
  assert.equal(normalizeLookupIp('  '), '');

  assert.equal(isPublicIpv4('113.118.113.77'), true);
  assert.equal(isPublicIpv4('10.0.0.1'), false);
  assert.equal(isPublicIpv4('172.16.0.1'), false);
  assert.equal(isPublicIpv4('192.168.1.1'), false);
  assert.equal(isPublicIpv4('127.0.0.1'), false);
  assert.equal(isPublicIpv4('100.64.0.1'), false);
  assert.equal(isPublicIpv4('2001:db8::1'), false);
});

test('parseRegionString understands v3 and v2 formats', () => {
  assert.deepEqual(parseRegionString(CN_REGION), {
    country: 'CN', region: '广东省', city: '深圳市', isp: '电信', countryCode: 'CN', isChina: true,
  });
  assert.deepEqual(parseRegionString(US_REGION), {
    country: 'US', region: 'California', city: 'San Jose', isp: 'Google', countryCode: 'US', isChina: false,
  });
  const v2 = parseRegionString('中国|华东|广东省|深圳市|0');
  assert.equal(v2.region, '广东省');
  assert.equal(v2.city, '深圳市');
  assert.equal(v2.isChina, true);
  assert.equal(parseRegionString('').country, '');
});

test('Searcher binary-searches a minimal xdb', () => {
  const searcher = new Searcher(sampleXdb());
  assert.equal(searcher.version, 4);
  assert.equal(searcher.searchIPv4(CN_IP), CN_REGION);
  assert.equal(searcher.search(US_IP), US_REGION);
  assert.equal(searcher.searchIPv4('9.9.9.9'), '');
  assert.throws(() => new Searcher(new Uint8Array(64)), /too small/);
});

test('resolveGeo prefers ip2region for CN IPv4 and caches the xdb', async () => {
  resetGeoCache();
  let loads = 0;
  const env = { GEO_KV: fakeKv(sampleXdb(), () => { loads += 1; }) };
  const connection = { ip: '113.118.113.77', original_ip: '113.118.113.77' };
  const cf = { country: 'US', region: 'California', city: 'San Jose' };

  const first = await resolveGeo(env, connection, cf);
  assert.equal(first.source, 'ip2region');
  assert.equal(first.country, 'CN');
  assert.equal(first.region, '广东省');
  assert.equal(first.city, '深圳市');
  assert.equal(first.isp, '电信');
  assert.equal(first.ip, '113.118.113.77');
  assert.equal(typeof first.updated_at, 'number');

  const second = await resolveGeo(env, connection, cf);
  assert.equal(second.city, '深圳市');
  assert.equal(loads, 1);
});

test('resolveGeo falls back to request.cf for non-CN, private, IPv6 and missing KV', async () => {
  resetGeoCache();
  const env = { GEO_KV: fakeKv(sampleXdb()) };
  const cf = { country: 'us', region: 'California', city: 'San Jose' };

  const nonCn = await resolveGeo(env, { ip: US_IP, original_ip: US_IP }, cf);
  assert.equal(nonCn.source, 'cf');
  assert.equal(nonCn.country, 'US');
  assert.equal(nonCn.city, 'San Jose');
  assert.equal(nonCn.isp, '');

  const privateIp = await resolveGeo(env, { ip: '10.0.0.1', original_ip: '10.0.0.1' }, cf);
  assert.equal(privateIp.source, 'cf');
  assert.equal(privateIp.country, 'US');

  const v6 = await resolveGeo(env, { ip: '2001:db8::1', original_ip: '2001:db8::1' }, cf);
  assert.equal(v6.source, 'cf');

  resetGeoCache();
  const noKv = await resolveGeo({}, { ip: CN_IP, original_ip: CN_IP }, cf);
  assert.equal(noKv.source, 'cf');
  assert.equal(noKv.country, 'US');

  resetGeoCache();
  const missing = await resolveGeo({ GEO_KV: fakeKv(null) }, { ip: CN_IP, original_ip: CN_IP }, {});
  assert.equal(missing.source, 'cf');
  assert.equal(missing.country, '');
  assert.equal(missing.city, '');
});

test('resolveGeo honors GEO_ENABLED=false and uses original_ip first', async () => {
  resetGeoCache();
  let loads = 0;
  const env = { GEO_KV: fakeKv(sampleXdb(), () => { loads += 1; }) };
  const disabled = await resolveGeo(
    { ...env, GEO_ENABLED: 'false' },
    { ip: '10.0.0.1', original_ip: CN_IP },
    { country: 'CF' },
  );
  assert.equal(disabled.source, 'cf');
  assert.equal(disabled.ip, CN_IP);
  assert.equal(loads, 0);

  assert.equal(geoEnabled({}), true);
  assert.equal(geoEnabled({ GEO_ENABLED: '0' }), false);
  assert.equal(geoEnabled({ GEO_ENABLED: 'off' }), false);
  assert.equal(geoEnabled({ GEO_ENABLED: 'true' }), true);

  resetGeoCache();
  const proxied = await resolveGeo(env, { ip: '10.0.0.1', original_ip: CN_IP }, {});
  assert.equal(proxied.source, 'ip2region');
  assert.equal(proxied.ip, CN_IP);
});

test('resolveGeo uses the client IPv4 hint only when the connection IP is not public IPv4', async () => {
  resetGeoCache();
  const env = { GEO_KV: fakeKv(sampleXdb()) };
  const cf = { country: 'US', region: 'California', city: 'San Jose' };

  const fromV6 = await resolveGeo(env, { ip: CN_V6_IP, original_ip: CN_V6_IP }, cf, CN_IP);
  assert.equal(fromV6.source, 'ip2region');
  assert.equal(fromV6.country, 'CN');
  assert.equal(fromV6.city, '深圳市');
  assert.equal(fromV6.ip, CN_IP);

  const privateConn = await resolveGeo(env, { ip: '10.0.0.1', original_ip: '10.0.0.1' }, cf, CN_IP);
  assert.equal(privateConn.source, 'ip2region');
  assert.equal(privateConn.city, '深圳市');

  const observedWins = await resolveGeo(env, { ip: CN_IP, original_ip: CN_IP }, cf, US_IP);
  assert.equal(observedWins.source, 'ip2region');
  assert.equal(observedWins.ip, CN_IP);

  const badHint = await resolveGeo(env, { ip: CN_V6_IP, original_ip: CN_V6_IP }, cf, '10.0.0.9');
  assert.equal(badHint.source, 'cf');
  assert.equal(badHint.country, 'US');
});

test('lookupXdbRegion returns null for non-CN or invalid IPs', () => {
  const searcher = new Searcher(sampleXdb());
  assert.deepEqual(lookupXdbRegion(searcher, CN_IP), {
    ip: CN_IP, country: 'CN', region: '广东省', city: '深圳市', isp: '电信',
  });
  assert.equal(lookupXdbRegion(searcher, US_IP), null);
  assert.equal(lookupXdbRegion(searcher, '10.0.0.1'), null);
  assert.equal(lookupXdbRegion(null, CN_IP), null);
});

test('parseIPv6 / isPublicIpv6 handle common forms', () => {
  assert.equal(parseIPv6('240e:3b7:100::1').length, 16);
  assert.equal(parseIPv6('240E:03B7:0100:0000:0000:0000:0000:0001').length, 16);
  assert.deepEqual(
    Array.from(parseIPv6('::1').slice(0, 2)),
    [0, 0],
  );
  assert.equal(parseIPv6('2001:db8::1')[2], 0x0d);
  assert.equal(parseIPv6('::ffff:113.118.113.77')[12], 113);
  assert.equal(parseIPv6('::ffff:113.118.113.77')[15], 77);
  assert.equal(parseIPv6('not-an-ip'), null);
  assert.equal(parseIPv6('240e:3b7::100::1'), null);
  assert.equal(parseIPv6('12345::1'), null);

  assert.equal(isPublicIpv6('240e:3b7:100::1'), true);
  assert.equal(isPublicIpv6('2001:db8::1'), false);
  assert.equal(isPublicIpv6('::1'), false);
  assert.equal(isPublicIpv6('fc00::1'), false);
  assert.equal(isPublicIpv6('fe80::1'), false);
  assert.equal(isPublicIpv6('ff02::1'), false);
});

test('Searcher binary-searches a minimal IPv6 xdb', () => {
  const searcher = new Searcher(sampleXdbV6());
  assert.equal(searcher.version, 6);
  assert.equal(searcher.searchIPv6(CN_V6_IP), CN_REGION);
  assert.equal(searcher.search(CN_V6_IP), CN_REGION);
  assert.equal(searcher.searchIPv6('240e:3b8::1'), '');
  assert.equal(searcher.searchIPv4(CN_IP), '');
});

test('resolveGeo prefers ip2region for CN IPv6 from sharded KV xdb', async () => {
  resetGeoCache();
  const v6 = sampleXdbV6();
  const bytes = new Uint8Array(v6);
  const split = Math.ceil(bytes.byteLength / 2);
  const part1 = bytes.slice(0, split).buffer;
  const part2 = bytes.slice(split).buffer;
  const env = { GEO_KV: fakeKv(sampleXdb(), undefined, [part1, part2]) };
  const cf = { country: 'US', region: 'California', city: 'San Jose' };
  const result = await resolveGeo(env, { ip: CN_V6_IP, original_ip: CN_V6_IP }, cf);
  assert.equal(result.source, 'ip2region');
  assert.equal(result.country, 'CN');
  assert.equal(result.city, '深圳市');
  assert.equal(result.ip, CN_V6_IP);

  const searcher = new Searcher([bytes.slice(0, split), bytes.slice(split)]);
  assert.equal(searcher.searchIPv6(CN_V6_IP), CN_REGION);
  assert.deepEqual(lookupXdbRegion([new Searcher(sampleXdb()), new Searcher(sampleXdbV6())], CN_V6_IP), {
    ip: CN_V6_IP, country: 'CN', region: '广东省', city: '深圳市', isp: '电信',
  });
});

test('searchRange reports the matched IPv6 range prefix length', () => {
  const searcher = new Searcher(wideXdbV6());
  assert.equal(searcher.searchRange(CN_V6_IP).region, CN_REGION);
  assert.equal(searcher.searchRange(CN_V6_IP).prefixLength, 48);
  assert.equal(searcher.searchRange(WIDE_V6_IP).region, CN_REGION);
  assert.equal(searcher.searchRange(WIDE_V6_IP).prefixLength, 32);
  assert.deepEqual(searcher.searchRange('2606:4700::1'), { region: '', prefixLength: 0 });
  assert.deepEqual(searcher.searchRange(CN_IP), { region: '', prefixLength: 0 });
});

test('resolveGeo downgrades carrier-wide IPv6 ranges to request.cf', async () => {
  resetGeoCache();
  const v6 = wideXdbV6();
  const bytes = new Uint8Array(v6);
  const split = Math.ceil(bytes.byteLength / 2);
  const env = { GEO_KV: fakeKv(sampleXdb(), undefined, [bytes.slice(0, split).buffer, bytes.slice(split).buffer]) };
  const cf = { country: 'CN', region: '上海市', city: '上海市' };

  const coarse = await resolveGeo(env, { ip: WIDE_V6_IP, original_ip: WIDE_V6_IP }, cf);
  assert.equal(coarse.source, 'cf');
  assert.equal(coarse.city, '上海市');
  assert.equal(coarse.isp, '');

  const specific = await resolveGeo(env, { ip: CN_V6_IP, original_ip: CN_V6_IP }, cf);
  assert.equal(specific.source, 'ip2region');
  assert.equal(specific.city, '深圳市');

  assert.equal(lookupXdbRegion(new Searcher(wideXdbV6()), WIDE_V6_IP), null);
  assert.deepEqual(lookupXdbRegion(new Searcher(wideXdbV6()), CN_V6_IP), {
    ip: CN_V6_IP, country: 'CN', region: '广东省', city: '深圳市', isp: '电信',
  });
});
