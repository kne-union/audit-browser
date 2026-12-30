import { safe } from './singleton';
import { parseUrl, truncate } from './utils';

const SKIP_INITIATOR = { xmlhttprequest: 1, fetch: 1, beacon: 1, ping: 1 };
const MAX_ITEMS = 50;
const MAX_SEEN = 400;
const NAV_WAIT = 5000;
const SLOW_MS = 3000;

const ms = value => (typeof value === 'number' && isFinite(value) && value >= 0 && value < 600000 ? Math.round(value) : null);

// 压缩后的文件大小；跨域且未返回 Timing-Allow-Origin 时浏览器给 0，按未知处理
const sizeOf = entry => {
  const value = entry.responseStatus >= 400 ? 0 : entry.encodedBodySize;
  return typeof value === 'number' && isFinite(value) && value > 0 ? Math.round(value) : null;
};

const cleanUrl = raw => {
  const url = parseUrl(raw);
  if (!url || !/^https?:$/.test(url.protocol)) return null;
  return truncate(url.origin + url.pathname, 200);
};

const endpointPrefix = endpoint => (endpoint ? endpoint.origin + endpoint.pathname.replace(/\/+$/, '') : '');

export const createPerf = host => {
  const report = host.report;
  const prefix = endpointPrefix(host.endpoint);
  const slowMs = host.slowMs || SLOW_MS;
  const seen = new Set();
  const pending = [];
  let calls = 0;
  let errors = 0;
  let slow = 0;
  let durationMs = 0;
  let navSent = false;
  let lcp = null;
  let observers = [];
  let navTimer = 0;
  let active = true;

  const remember = key => {
    if (seen.has(key) || seen.size >= MAX_SEEN) return false;
    seen.add(key);
    return true;
  };

  const pushItem = item => {
    calls++;
    durationMs += item.durationMs || 0;
    if (item.failed) errors++;
    if (item.durationMs >= slowMs) slow++;
    pending.push(item);
    if (pending.length > MAX_ITEMS) {
      pending.sort((a, b) => Number(b.failed) - Number(a.failed) || b.durationMs - a.durationMs);
      pending.length = MAX_ITEMS;
    }
  };

  const addResource = entry => {
    if (!active || !entry) return;
    const initiator = String(entry.initiatorType || '');
    if (SKIP_INITIATOR[initiator]) return;
    const url = cleanUrl(entry.name);
    if (!url || (prefix && url.indexOf(prefix) === 0)) return;
    const key = `${url}|${Math.round(entry.startTime || 0)}|${initiator}`;
    if (!remember(key)) return;
    pushItem({ url, durationMs: ms(entry.duration) || 0, bytes: sizeOf(entry), initiatorType: truncate(initiator, 32), failed: false });
  };

  const fail = source =>
    safe(() => {
      if (!active) return;
      const url = cleanUrl(source);
      if (!url || (prefix && url.indexOf(prefix) === 0)) return;
      const key = `fail|${url}`;
      if (!remember(key)) return;
      pushItem({ url, durationMs: 0, bytes: null, initiatorType: null, failed: true });
    });

  const paintValue = name => {
    const list = safe(() => performance.getEntriesByType('paint'), []) || [];
    const found = list.find(item => item.name === name);
    return found ? ms(found.startTime) : null;
  };

  const navigationPayload = () => {
    const nav = (safe(() => performance.getEntriesByType('navigation'), []) || [])[0];
    const timing = window.performance && window.performance.timing;
    const start = nav ? 0 : timing && timing.navigationStart;
    const since = value => (start && value ? ms(value - start) : null);
    return {
      ttfb: nav ? ms(nav.responseStart - nav.requestStart) : since(timing && timing.responseStart),
      fp: paintValue('first-paint'),
      fcp: paintValue('first-contentful-paint'),
      lcp: ms(lcp),
      domReady: nav ? ms(nav.domContentLoadedEventEnd) : since(timing && timing.domContentLoadedEventEnd),
      load: nav ? ms(nav.loadEventEnd || nav.duration) : since(timing && timing.loadEventEnd)
    };
  };

  const sendNavigation = force => {
    if (!active || navSent) return;
    const payload = navigationPayload();
    if (!force && payload.load == null && payload.domReady == null) return;
    if (!Object.keys(payload).some(key => payload[key] != null)) return;
    navSent = true;
    if (navTimer) {
      clearTimeout(navTimer);
      navTimer = 0;
    }
    report('navigation', payload);
  };

  const flush = force =>
    safe(() => {
      if (!active) return;
      sendNavigation(!!force);
      if (!calls) return;
      const items = pending.slice();
      report('resources', { calls, errors, slow, durationMs, items });
      pending.length = 0;
      calls = 0;
      errors = 0;
      slow = 0;
      durationMs = 0;
    });

  const observe = (type, handler) => {
    if (typeof PerformanceObserver !== 'function') return;
    safe(() => {
      const observer = new PerformanceObserver(list => safe(() => list.getEntries().forEach(handler)));
      try {
        observer.observe({ type, buffered: true });
      } catch (e) {
        observer.observe({ entryTypes: [type] });
      }
      observers.push(observer);
    });
  };

  observe('resource', addResource);
  observe('largest-contentful-paint', entry => {
    const value = ms(entry.startTime || entry.renderTime || entry.loadTime);
    if (value != null) lcp = value;
  });
  (safe(() => performance.getEntriesByType('resource'), []) || []).forEach(addResource);

  const onLoad = () => {
    if (!navSent) navTimer = setTimeout(() => sendNavigation(true), NAV_WAIT);
  };
  if (document.readyState === 'complete') onLoad();
  else window.addEventListener('load', onLoad);

  return {
    fail,
    flush,
    stop: () => {
      flush(true);
      active = false;
      if (navTimer) clearTimeout(navTimer);
      window.removeEventListener('load', onLoad);
      observers.forEach(observer => safe(() => observer.disconnect()));
      observers = [];
    }
  };
};
