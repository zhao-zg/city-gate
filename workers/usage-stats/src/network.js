// Best-effort connection/proxy metadata derived from request headers.
// Values from the report body are never trusted for this: the connecting IP
// comes from CF-Connecting-IP, and the original IP is the first different
// address found in a forwarding chain.

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_RE = /^[0-9a-f:.]+$/i;

function splitOutsideQuotes(text, delimiter) {
  const parts = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      quoted = !quoted;
      current += char;
    } else if (char === delimiter && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

function stripQuotes(value) {
  return value.replace(/^"+|"+$/g, '');
}

export function cleanIp(raw) {
  if (typeof raw !== 'string') return '';
  let text = stripQuotes(raw.trim());
  if (!text || text.length > 64) return '';
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close === -1) return '';
    text = text.slice(1, close);
  } else if (!IPV4_RE.test(text)) {
    // Strip an attached port from IPv4:port. IPv6 with ports is normally bracketed.
    const colon = text.lastIndexOf(':');
    if (colon !== -1 && /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(text)) {
      text = text.slice(0, colon);
    }
  }
  if (IPV4_RE.test(text)) return text;
  if (text.includes(':') && text.length >= 2 && text.length <= 45
      && IPV6_RE.test(text) && !text.startsWith(':') && !text.endsWith(':')) {
    if (text.includes('::') || text.split(':').length === 8) return text;
  }
  return '';
}

function parseXff(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  return splitOutsideQuotes(value, ',').map(cleanIp).filter(Boolean);
}

function parseForwarded(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const out = [];
  for (const element of splitOutsideQuotes(value, ',')) {
    for (const parameter of splitOutsideQuotes(element, ';')) {
      const index = parameter.indexOf('=');
      if (index === -1) continue;
      if (parameter.slice(0, index).trim().toLowerCase() !== 'for') continue;
      const ip = cleanIp(stripQuotes(parameter.slice(index + 1).trim()));
      if (ip) out.push(ip);
    }
  }
  return out;
}

/**
 * @param {Request} request
 * @returns {{ ip: string, original_ip: string|null, is_proxy: number }}
 */
export function inspectNetwork(request) {
  const headers = request.headers;
  const cf = request.cf || {};
  const connecting = cleanIp(headers.get('cf-connecting-ip'));
  const chain = [
    ...parseForwarded(headers.get('forwarded')),
    ...parseXff(headers.get('x-forwarded-for')),
    cleanIp(headers.get('x-real-ip')),
    cleanIp(headers.get('true-client-ip')),
  ].filter(Boolean);
  const ip = connecting || chain[0] || '';
  let original = '';
  for (const candidate of chain) {
    if (candidate && candidate !== ip) {
      original = candidate;
      break;
    }
  }
  const corporateProxy = cf.botManagement && cf.botManagement.corporateProxy === true;
  const isProxy = Boolean(
    original
    || headers.get('forwarded')
    || headers.get('via')
    || headers.get('proxy-connection')
    || corporateProxy,
  );
  return {
    ip,
    original_ip: original || (isProxy ? null : (ip || null)),
    is_proxy: isProxy ? 1 : 0,
  };
}
