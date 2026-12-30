import { safe } from './singleton';
import { parseUrl, truncate } from './utils';

const SKIP_INITIATOR = { xmlhttprequest: 1, fetch: 1, beacon: 1, ping: 1 };
const MAX_ITEMS = 50;
const MAX_SEEN = 400;
const NAV_WAIT = 5000;
const LCP_WAIT = 15000;
const SLOW_MS = 3000;
const LCP_STOP = ['pointerdown', 'keydown', 'touchstart'];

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
  const failed = new Set();
  const pending = [];
  let calls = 0;
  let errors = 0;
  let slow = 0;
  let durationMs = 0;
  let navSent = false;
  let lcp = null;
  let lcpOpen = false;
  let observers = [];
  let navTimer = 0;
  let loaded = false;
  let loadedAt = 0;
  let active = true;

  const remember = key => {
    if (seen.has(key)) return false;
    // 满额后成功资源不再记入集合，总数仍继续累计
    if (seen.size < MAX_SEEN) seen.add(key);
    return true;
  };

  const rememberFail = url => {
    const key = `fail|${url}`;
    if (failed.has(key)) return false;
    if (failed.size < MAX_SEEN) failed.add(key);
    return failed.has(key);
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
      if (!rememberFail(url)) return;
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

  const clearNavTimer = () => {
    if (!navTimer) return;
    clearTimeout(navTimer);
    navTimer = 0;
  };

  const sendNavigation = force => {
    if (!active || navSent) return;
    const payload = navigationPayload();
    if (!force && payload.load == null && payload.domReady == null) return;
    if (!Object.keys(payload).some(key => payload[key] != null)) return;
    navSent = true;
    clearNavTimer();
    report('navigation', payload);
  };

  const stopLcp = () => {
    lcpOpen = false;
  };

  const scheduleNavigation = wait => {
    if (!active || navSent) return;
    clearNavTimer();
    navTimer = setTimeout(() => {
      navTimer = 0;
      // 观察器还在且尚未得到 LCP 时再等一段，避免慢页面把首屏丢掉
      if (lcp == null && lcpOpen && wait === NAV_WAIT) scheduleNavigation(LCP_WAIT - NAV_WAIT);
      else sendNavigation(true);
    }, wait);
  };

  const onInteract = () => {
    if (!active) return;
    stopLcp();
    if (loaded) sendNavigation(true);
  };

  const onHidden = () => {
    if (document.visibilityState !== 'hidden') return;
    stopLcp();
    // 页面还没 load 完就切到后台时，先不把 navigation 标成已发送，load 之后还能补上 LCP
    if (loaded) sendNavigation(true);
  };

  const flush = force =>
    safe(() => {
      if (!active) return;
      const waited = loaded ? Date.now() - loadedAt : 0;
      const lcpSettled = !lcpOpen || lcp != null || waited >= LCP_WAIT;
      // 尚未 load 时，隐藏页面的强制刷新也不能提前把 navigation 标成已发送
      if (loaded && (force || (waited >= NAV_WAIT && lcpSettled))) sendNavigation(true);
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
      if (type === 'largest-contentful-paint') lcpOpen = true;
    });
  };

  observe('resource', addResource);
  observe('largest-contentful-paint', entry => {
    if (!lcpOpen) return;
    const value = ms(entry.startTime || entry.renderTime || entry.loadTime);
    if (value != null) lcp = value;
  });
  (safe(() => performance.getEntriesByType('resource'), []) || []).forEach(addResource);

  const onLoad = () => {
    loaded = true;
    loadedAt = Date.now();
    if (!navSent) scheduleNavigation(NAV_WAIT);
  };
  LCP_STOP.forEach(type => window.addEventListener(type, onInteract, true));
  document.addEventListener('visibilitychange', onHidden);
  if (document.readyState === 'complete') onLoad();
  else window.addEventListener('load', onLoad);

  return {
    fail,
    flush,
    stop: () => {
      stopLcp();
      flush(true);
      if (!loaded) sendNavigation(true);
      active = false;
      clearNavTimer();
      window.removeEventListener('load', onLoad);
      document.removeEventListener('visibilitychange', onHidden);
      LCP_STOP.forEach(type => window.removeEventListener(type, onInteract, true));
      observers.forEach(observer => safe(() => observer.disconnect()));
      observers = [];
    }
  };
};
