import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanIp, inspectNetwork } from '../src/network.js';

function req(headers = {}, cf = {}) {
  return { headers: new Headers(headers), cf };
}

test('cleanIp accepts common address forms and rejects garbage', () => {
  assert.equal(cleanIp('203.0.113.10'), '203.0.113.10');
  assert.equal(cleanIp('"203.0.113.10"'), '203.0.113.10');
  assert.equal(cleanIp('203.0.113.10:443'), '203.0.113.10');
  assert.equal(cleanIp('[2001:db8::1]:8080'), '2001:db8::1');
  assert.equal(cleanIp('2001:db8::1'), '2001:db8::1');
  assert.equal(cleanIp('not-an-ip'), '');
  assert.equal(cleanIp('999.1.1.1'), '');
  assert.equal(cleanIp(null), '');
});

test('a direct request has no proxy signal', () => {
  assert.deepEqual(inspectNetwork(req({ 'CF-Connecting-IP': '203.0.113.10' })), {
    ip: '203.0.113.10',
    original_ip: '203.0.113.10',
    is_proxy: 0,
  });
});

test('an X-Forwarded-For chain exposes the original IP and proxy flag', () => {
  assert.deepEqual(inspectNetwork(req({
    'CF-Connecting-IP': '10.0.0.1',
    'X-Forwarded-For': '203.0.113.9, 10.0.0.1',
  })), {
    ip: '10.0.0.1',
    original_ip: '203.0.113.9',
    is_proxy: 1,
  });
});

test('Forwarded supports quoted IPv6 with a port', () => {
  assert.deepEqual(inspectNetwork(req({
    'CF-Connecting-IP': '10.0.0.1',
    Forwarded: 'for="[2001:db8::5]:443";proto=https',
  })), {
    ip: '10.0.0.1',
    original_ip: '2001:db8::5',
    is_proxy: 1,
  });
});

test('proxy-only headers set the flag without inventing an original IP', () => {
  assert.deepEqual(inspectNetwork(req({
    'CF-Connecting-IP': '203.0.113.10',
    Via: '1.1 proxy',
  })), {
    ip: '203.0.113.10',
    original_ip: null,
    is_proxy: 1,
  });
});

test('Cloudflare corporate-proxy signal is honored and equal chains are not proxies', () => {
  assert.equal(inspectNetwork(req({ 'CF-Connecting-IP': '10.0.0.1' }, {
    botManagement: { corporateProxy: true },
  })).is_proxy, 1);
  assert.equal(inspectNetwork(req({
    'CF-Connecting-IP': '203.0.113.10',
    'X-Forwarded-For': '203.0.113.10',
  })).is_proxy, 0);
});
