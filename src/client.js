import { safe } from './singleton';
import { extractUtm, getPagePath, hasUtm, isId, isSampled, pickScalars, randomId, sanitizeUrl, templatePath, truncate, createStorage } from './utils';
import { createTransport, request, MAX_EVENTS } from './transport';
import { instrumentNetwork } from './network';
import { createPerf } from './perf';
import { isNoise, normalizeError } from './errors';

const MAX_STAY = 30 * 60 * 1000;
const MAX_SAME_ERROR = 5;
const AUTO_KEYS = ['pageview', 'click', 'error', 'resource', 'perf', 'api', 'presence', 'trace'];
const RESOURCE_TAGS = ['IMG', 'SCRIPT', 'LINK', 'VIDEO', 'AUDIO', 'SOURCE', 'IFRAME', 'EMBED', 'OBJECT', 'TRACK'];
const DEFAULTS = { enabled: true, sampleRate: 1, perfSampleRate: 1, flushInterval: 5000, batchSize: 20, presenceInterval: 60000, sessionTimeout: 30 * 60 * 1000, configInterval: 5 * 60 * 1000 };
const RANGES = {
  sampleRate: [0, 1],
  perfSampleRate: [0, 1],
  flushInterval: [1000, 5 * 60 * 1000],
  batchSize: [1, MAX_EVENTS],
  presenceInterval: [5000, 5 * 60 * 1000],
  sessionTimeout: [60 * 1000, 24 * 60 * 60 * 1000],
  configInterval: [10000, 60 * 60 * 1000]
};

const isVisible = () => document.visibilityState !== 'hidden';

const normalizeAuto = autoTrack => {
  const result = {};
  AUTO_KEYS.forEach(key => {
    if (autoTrack === false) result[key] = false;
    else result[key] = !(autoTrack && typeof autoTrack === 'object' && autoTrack[key] === false);
  });
  return result;
};

const mergeConfig = (prev, remote) => {
  const next = Object.assign({}, prev);
  if (!remote) return next;
  if (typeof remote.enabled === 'boolean') next.enabled = remote.enabled;
  Object.keys(RANGES).forEach(key => {
    const value = remote[key];
    if (typeof value === 'number' && isFinite(value) && (value > 0 || key === 'sampleRate' || key === 'perfSampleRate')) next[key] = Math.min(RANGES[key][1], Math.max(RANGES[key][0], value));
  });
  next.batchSize = Math.round(next.batchSize);
  return next;
};

export const createClient = (options, endpoint) => {
  const base = (endpoint.origin === window.location.origin ? '' : endpoint.origin) + endpoint.pathname.replace(/\/+$/, '');
  const app = options.app == null ? null : String(options.app);
  const env = options.env == null ? null : String(options.env);
  const release = options.release == null ? null : String(options.release);
  const auto = normalizeAuto(options.autoTrack);
  const clientKey = options.clientKey ? String(options.clientKey) : null;
  const encodedKey = clientKey && encodeURIComponent(clientKey);
  const configUrl = `${base}/client-config${clientKey ? `?clientKey=${encodedKey}` : ''}`;
  const storage = createStorage(clientKey ? `kne_audit:${encodedKey}:${app || base}` : `kne_audit:${app || base}`);
  const nativeFetch = window.fetch.bind(window);
  const resolveRoute = typeof options.resolveRoute === 'function' ? options.resolveRoute : null;

  let config = DEFAULTS;
  let running = false;
  let run = 0;
  let configReady = false;
  let configPending = Promise.resolve();
  let visitor = null;
  let session = null;
  let custom = {};
  let label = null;
  let page = null;
  let cleanups = [];
  let perf = null;
  let timers = {};
  let frozen = {};
  let errorCounts = {};

  const listen = (target, type, handler, capture) => {
    const wrapped = event => safe(() => handler(event));
    target.addEventListener(type, wrapped, !!capture);
    cleanups.push(() => target.removeEventListener(type, wrapped, !!capture));
  };

  const loadVisitor = () => {
    const saved = storage.get('visitor');
    if (saved && isId(saved.id) && typeof saved.firstSeenAt === 'number') return saved;
    const created = { id: randomId(), firstSeenAt: Date.now() };
    storage.set('visitor', created);
    return created;
  };

  const saveSession = next => {
    session = next;
    storage.set('session', next);
    return next;
  };

  const newSession = () => saveSession({ id: randomId(), activeAt: Date.now(), referrer: sanitizeUrl(document.referrer), utm: extractUtm(window.location) });

  const readSession = () => {
    const saved = storage.get('session');
    if (saved && isId(saved.id) && typeof saved.activeAt === 'number') {
      if (session && saved.id !== session.id) freeze(session);
      session = saved;
    } else if (session) storage.set('session', session);
    else newSession();
    return session;
  };

  function buildContext(target) {
    const screen = window.screen || {};
    const utm = target.utm || {};
    const context = Object.assign(
      {
        screenWidth: screen.width || null,
        screenHeight: screen.height || null,
        language: window.navigator.language || null,
        systemLanguage: window.navigator.systemLanguage || window.navigator.userLanguage || null,
        referrer: target.referrer || null,
        utmSource: utm.utmSource || null,
        utmMedium: utm.utmMedium || null,
        utmCampaign: utm.utmCampaign || null,
        label,
        bizId: null
      },
      custom
    );
    if (label !== null) context.label = label;
    return context;
  }

  // 会话切换后，旧会话尚未发送的事件沿用切换前的上下文
  const freeze = old => {
    if (frozen[old.id]) return;
    const keys = Object.keys(frozen);
    if (keys.length > 20) delete frozen[keys[0]];
    frozen[old.id] = buildContext(old);
  };

  const isExpired = target => Date.now() - target.activeAt >= config.sessionTimeout;

  const currentSession = () => {
    const target = readSession();
    if (!isExpired(target)) return target;
    freeze(target);
    errorCounts = {};
    return newSession();
  };

  const touch = throttle => {
    const target = currentSession();
    const now = Date.now();
    if (throttle && now - target.activeAt < 5000) return target;
    return saveSession(Object.assign({}, target, { activeAt: now }));
  };

  const rotate = () => {
    freeze(readSession());
    label = null;
    errorCounts = {};
    return newSession();
  };

  const allowed = sessionId => config.enabled && isSampled(sessionId, config.sampleRate);

  const locate = () => {
    const location = window.location;
    const path = getPagePath(location);
    const resolved = resolveRoute ? safe(() => resolveRoute(location), null) : null;
    const customRoute = typeof resolved === 'string' && resolved ? truncate(resolved, 200) : null;
    return { key: `${path}|${customRoute || ''}`, pageUrl: sanitizeUrl(location.href), route: customRoute || templatePath(path) };
  };

  const transport = createTransport({
    storage,
    fetch: nativeFetch,
    url: `${base}/ingest`,
    ready: immediate => running && (configReady || !!immediate),
    batchSize: () => config.batchSize,
    accept: item => allowed(item.sessionId),
    envelope: (item, events) => ({
      app,
      env,
      release,
      ...(clientKey ? { clientKey } : {}),
      visitorId: visitor.id,
      firstSeenAt: visitor.firstSeenAt,
      sessionId: item.sessionId,
      context: item.context || frozen[item.sessionId] || buildContext(session && item.sessionId === session.id ? session : {}),
      events
    }),
    onResponse: (data, sessionId) => {
      if (running && data.resetSession === true && readSession().id === sessionId) rotate();
    }
  });

  const record = (type, name, payload, extra = {}) => {
    if (!running || !config.enabled) return;
    const sessionId = extra.sessionId || (extra.touch ? touch() : currentSession()).id;
    if (!allowed(sessionId)) return;
    // 性能单独采样，未命中的会话照常上报其他事件
    if (type === 'perf' && !isSampled(sessionId, config.perfSampleRate ?? 1)) return;
    if (!extra.page) syncPage();
    const where = extra.page || page || locate();
    transport.add({
      sessionId,
      event: {
        eventId: randomId(),
        type,
        name: truncate(name, 200),
        occurredAt: Date.now(),
        pageUrl: where.pageUrl,
        route: where.route,
        referrer: where.referrer !== undefined ? where.referrer : sanitizeUrl(document.referrer),
        traceId: extra.traceId || null,
        payload
      }
    });
  };

  const pausePage = () => {
    if (page && page.since !== null) {
      page.stayed += Math.max(0, Date.now() - page.since);
      page.since = null;
    }
  };

  const leavePage = () => {
    if (!page) return;
    pausePage();
    const left = page;
    page = null;
    const durationMs = Math.min(MAX_STAY, left.stayed);
    if (durationMs > 0) record('track', 'pageleave', { durationMs }, { page: left, sessionId: left.sessionId });
  };

  const enterPage = (where, referrer) => {
    const target = touch();
    if (!hasUtm(target.utm)) {
      const utm = extractUtm(window.location);
      if (hasUtm(utm)) saveSession(Object.assign({}, target, { utm }));
    }
    page = Object.assign({ referrer, sessionId: target.id, stayed: 0, since: isVisible() ? Date.now() : null }, where);
    record('track', 'pageview', {}, { page, sessionId: target.id });
  };

  function syncPage() {
    if (!running || !auto.pageview || !page) return;
    const where = locate();
    if (where.key === page.key) return;
    const referrer = page.pageUrl;
    leavePage();
    enterPage(where, referrer);
  }

  const recordError = (error, opts, manual) => {
    if (!running) return;
    const { name, rawSource, payload } = normalizeError(error, opts);
    if (!manual) {
      if (isNoise(rawSource, payload.stack)) return;
      const key = `${payload.errorType}|${name}|${payload.message}|${payload.source || ''}`;
      if (!errorCounts[key] && Object.keys(errorCounts).length >= 200) return;
      errorCounts[key] = (errorCounts[key] || 0) + 1;
      if (errorCounts[key] > MAX_SAME_ERROR) return;
    }
    record('error', name, payload, { touch: manual, traceId: opts && isId(opts.traceId) ? opts.traceId : null });
  };

  const onError = event => {
    const target = event.target;
    if (target && target !== window && target.tagName) {
      const tag = String(target.tagName).toUpperCase();
      if ((!auto.resource && !auto.perf) || RESOURCE_TAGS.indexOf(tag) < 0) return;
      const source = target.currentSrc || target.src || target.href || target.data;
      if (!source || typeof source !== 'string') return;
      if (perf) perf.fail(source);
      if (!auto.resource) return;
      recordError({ name: 'ResourceError', message: `Failed to load ${tag.toLowerCase()}` }, { errorType: 'resource', source });
      return;
    }
    if (!auto.error) return;
    const error = event.error || { name: 'Error', message: event.message || 'Unknown error' };
    recordError(error, { errorType: 'js', source: event.filename, lineno: event.lineno, colno: event.colno });
  };

  const clearTimers = () => {
    Object.keys(timers).forEach(key => clearInterval(timers[key]));
    timers = {};
  };

  const startTimers = () => {
    clearTimers();
    timers.flush = setInterval(() => {
      safe(() => perf && perf.flush());
      safe(transport.tick);
    }, config.flushInterval);
    timers.config = setInterval(() => loadConfig(), config.configInterval);
    if (auto.presence) {
      timers.presence = setInterval(
        () =>
          safe(() => {
            // 心跳沿用当前会话，不续期也不轮换
            if (isVisible()) record('presence', 'presence', {}, { sessionId: readSession().id });
          }),
        config.presenceInterval
      );
    }
  };

  function loadConfig() {
    const current = run;
    return request(nativeFetch, configUrl, { method: 'GET' }, 3000)
      .then(
        ({ data }) => data,
        () => null
      )
      .then(data =>
        safe(() => {
          if (current !== run) return;
          const next = mergeConfig(config, data);
          const changed = ['flushInterval', 'configInterval', 'presenceInterval'].some(key => next[key] !== config[key]);
          config = next;
          if (changed) startTimers();
          if (!config.enabled) transport.clear();
          if (!configReady) {
            configReady = true;
            transport.tick();
          }
        })
      );
  }

  const install = () => {
    ['pointerdown', 'mousedown', 'click', 'keydown', 'touchstart', 'wheel'].forEach(type => listen(window, type, () => touch(true), true));
    if (auto.click) {
      listen(
        document,
        'click',
        event => {
          const node = event.target && (event.target.closest ? event.target : event.target.parentElement);
          const element = node && node.closest('[data-audit]');
          const target = element && element.getAttribute('data-audit');
          if (target) record('track', 'click', { target: truncate(target, 200) }, { touch: true });
        },
        true
      );
    }
    if (auto.error || auto.resource || auto.perf) listen(window, 'error', onError, true);
    if (auto.perf) {
      // 打开耗时属于最初进入的页面，上报前可能已切换路由
      const landing = locate();
      perf = createPerf({
        endpoint,
        report: (name, payload) => record('perf', name, payload, name === 'navigation' ? { page: landing } : {})
      });
      cleanups.push(() => {
        if (perf) perf.stop();
        perf = null;
      });
    }
    if (auto.error) listen(window, 'unhandledrejection', event => recordError(event.reason, { errorType: 'promise' }));
    if (auto.pageview) {
      const history = window.history;
      ['pushState', 'replaceState'].forEach(method => {
        const original = history[method];
        const current = run;
        const wrapper = function () {
          const result = original.apply(this, arguments);
          if (current === run) safe(syncPage);
          return result;
        };
        history[method] = wrapper;
        cleanups.push(() => {
          if (history[method] === wrapper) history[method] = original;
        });
      });
      listen(window, 'popstate', syncPage);
      listen(window, 'hashchange', syncPage);
    }
    if (auto.trace || auto.api) {
      cleanups.push(
        instrumentNetwork({
          endpoint,
          targets: options.tracePropagationTargets,
          trace: auto.trace,
          reportApi: auto.api,
          getTrace: () => {
            if (!config.enabled) return null;
            const { id } = currentSession();
            return allowed(id) ? { sessionId: id, bizId: custom.bizId } : null;
          },
          report: (payload, extra) => record('client_api', `${payload.method} ${payload.url}`, payload, extra)
        })
      );
    }
    listen(document, 'visibilitychange', () => {
      if (isVisible()) {
        if (page && page.since === null) page.since = Date.now();
      } else {
        pausePage();
        if (perf) perf.flush(true);
        transport.flush(true);
      }
    });
    listen(window, 'pagehide', () => {
      leavePage();
      if (perf) perf.flush(true);
      transport.flush(true);
    });
    listen(window, 'pageshow', event => {
      if (event.persisted && auto.pageview && !page) enterPage(locate(), sanitizeUrl(document.referrer));
    });
    listen(window, 'online', () => transport.flush());
  };

  const uninstall = () => {
    page = null;
    running = false;
    run++;
    clearTimers();
    cleanups.forEach(cleanup => safe(cleanup));
    cleanups = [];
  };

  const start = () => {
    run++;
    running = true;
    configReady = false;
    frozen = {};
    errorCounts = {};
    visitor = loadVisitor();
    touch();
    transport.restore();
    install();
    startTimers();
    if (auto.pageview) enterPage(locate(), sanitizeUrl(document.referrer));
    configPending = loadConfig();
  };

  const safeStart = () => {
    try {
      start();
    } catch (e) {
      uninstall();
      transport.clear();
    }
  };

  if (options.consent !== false) safeStart();

  return {
    track: (name, props) => {
      if (!running || typeof name !== 'string' || !name) return;
      record('track', truncate(name, 100), pickScalars(props), { touch: true });
    },
    captureError: (error, opts) => recordError(error, opts, true),
    setContext: context => {
      if (!context || typeof context !== 'object') return;
      const next = Object.assign({}, custom, pickScalars(context));
      Object.keys(next).forEach(key => {
        if (next[key] === null) delete next[key];
      });
      custom = pickScalars(next);
    },
    identify: value => {
      const text = value === null || value === undefined || (typeof value !== 'string' && typeof value !== 'number') ? '' : String(value);
      label = text ? truncate(text, 100) : null;
    },
    resetSession: () => {
      if (!running) {
        label = null;
        return null;
      }
      return rotate().id;
    },
    setConsent: consent => {
      if (consent && !running) safeStart();
      else if (!consent && running) {
        uninstall();
        transport.clear();
        label = null;
        session = null;
        visitor = null;
        storage.remove('session');
        storage.remove('visitor');
      }
    },
    flush: () =>
      running
        ? configPending.then(() => {
            if (perf) perf.flush();
            return transport.flush();
          })
        : Promise.resolve(),
    shutdown: () => {
      if (!running) return Promise.resolve();
      leavePage();
      if (perf) perf.flush(true);
      const done = transport.stop();
      uninstall();
      return done;
    },
    getSessionId: () => (running ? currentSession().id : null)
  };
};
