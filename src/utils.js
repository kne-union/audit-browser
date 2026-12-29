import { safe } from './singleton';

export const isId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

const getCrypto = () => {
  const c = window.crypto || window.msCrypto;
  return c && typeof c.getRandomValues === 'function' ? c : null;
};

export const hasCrypto = () => !!getCrypto();

export const randomId = () => {
  const bytes = getCrypto().getRandomValues(new Uint8Array(16));
  let id = '';
  for (let i = 0; i < 16; i++) id += (bytes[i] + 256).toString(16).slice(1);
  return id;
};

// 取与会话 ID 生成无关的固定片段，保证同一会话在各标签页采样结果一致
export const isSampled = (sessionId, rate) => {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return parseInt(sessionId.slice(0, 8), 16) / 0x100000000 < rate;
};

export const truncate = (value, max) => {
  if (value === undefined || value === null) return null;
  const text = String(value);
  return text.length > max ? text.slice(0, max) : text;
};

export const byteLength = text => {
  let size = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) size += 1;
    else if (c < 0x800) size += 2;
    else if (c >= 0xd800 && c < 0xdc00) {
      size += 4;
      i++;
    } else size += 3;
  }
  return size;
};

export const isScalar = value => value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && isFinite(value));

export const pickScalars = (input, max = 20) => {
  const output = {};
  if (!input || typeof input !== 'object') return output;
  let count = 0;
  Object.keys(input).some(key => {
    const value = input[key];
    if (isScalar(value) && key !== '__proto__') {
      output[truncate(key, 64)] = typeof value === 'string' ? truncate(value, 256) : value;
      count++;
    }
    return count >= max;
  });
  return output;
};

export const createStorage = prefix => {
  const memory = {};
  let useMemory = false;
  const key = name => `${prefix}:${name}`;
  return {
    get: name => {
      if (useMemory) return memory[name] || null;
      const raw = safe(() => window.localStorage.getItem(key(name)), null);
      if (!raw) return null;
      const value = safe(() => JSON.parse(raw), null);
      return value && typeof value === 'object' ? value : null;
    },
    set: (name, value) => {
      memory[name] = value;
      try {
        window.localStorage.setItem(key(name), JSON.stringify(value));
      } catch (e) {
        useMemory = true;
      }
    },
    remove: name => {
      delete memory[name];
      safe(() => window.localStorage.removeItem(key(name)));
    }
  };
};

export const parseUrl = value => safe(() => new URL(String(value), window.location.href), null);

const SENSITIVE_KEY = /(token|secret|passw|pwd|passwd|^pass$|^sig$|^sign$|auth|credential|session|ticket|^(code|key|otp|shorten|policy|jwt|usersig|apikey|api_key|access_key)$|invite|signature|^(x-amz-|x-oss-|q-sign)|email|phone|mobile)/i;

const isTokenLike = value => value.length >= 24 && /^[A-Za-z0-9_\-.%=+]+$/.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value);

const redactQuery = query =>
  query
    .split('&')
    .map(pair => {
      const index = pair.indexOf('=');
      if (index < 0) return pair;
      const rawKey = pair.slice(0, index);
      const key = safe(() => decodeURIComponent(rawKey), rawKey);
      if (/^utm_/i.test(key)) return pair;
      return SENSITIVE_KEY.test(key) || isTokenLike(pair.slice(index + 1)) ? `${rawKey}=[REDACTED]` : pair;
    })
    .join('&');

export const getHashRoute = hash => (hash && hash.startsWith('#/') ? hash.slice(1) : null);

// 服务端仍会完整脱敏，这里先去掉明显的凭证参数
export const sanitizeUrl = value => {
  if (!value) return null;
  const url = parseUrl(value);
  if (!url) return null;
  if (!/^https?:$/.test(url.protocol)) return url.protocol === 'file:' ? truncate(`file://${url.pathname}`, 1000) : null;
  let text = url.origin + url.pathname;
  if (url.search.length > 1) text += `?${redactQuery(url.search.slice(1))}`;
  const route = getHashRoute(url.hash);
  if (route) {
    const index = route.indexOf('?');
    text += `#${index < 0 ? route : `${route.slice(0, index)}?${redactQuery(route.slice(index + 1))}`}`;
  }
  return truncate(text, 1000);
};

const isIdSegment = segment =>
  !!segment &&
  segment[0] !== ':' &&
  (/^\d+$/.test(segment) ||
    /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(segment) ||
    /^[0-9a-f]{16,}$/i.test(segment) ||
    (segment.length >= 20 && /\d/.test(segment) && /^[\w.~%-]+$/.test(segment)) ||
    (segment.length >= 8 && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /\d/.test(segment) && /^[A-Za-z0-9_-]+$/.test(segment)));

export const templatePath = path => {
  const [base, hash] = (path || '/').split('#');
  return truncate(template(base) + (hash ? `#${template(hash)}` : ''), 200);
};

const template = path =>
  (path || '/')
    .split('/')
    .map(segment => (isIdSegment(segment) ? ':id' : segment))
    .join('/');

export const getPagePath = location => {
  const route = getHashRoute(location.hash);
  return (location.pathname || '/') + (route ? `#${route.split('?')[0]}` : '');
};

export const extractUtm = location => {
  const route = getHashRoute(location.hash);
  const hashQuery = route && route.indexOf('?') >= 0 ? route.slice(route.indexOf('?') + 1) : '';
  const queries = [new URLSearchParams(location.search), new URLSearchParams(hashQuery)];
  const read = name => {
    const value = queries[0].get(name) || queries[1].get(name);
    return value ? truncate(value, 100) : null;
  };
  return { utmSource: read('utm_source'), utmMedium: read('utm_medium'), utmCampaign: read('utm_campaign') };
};

export const hasUtm = utm => !!(utm && (utm.utmSource || utm.utmMedium || utm.utmCampaign));
