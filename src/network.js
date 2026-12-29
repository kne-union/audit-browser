import { safe } from './singleton';
import { isId, parseUrl, randomId, templatePath, truncate } from './utils';

const TRACE = 'x-audit-trace-id';
const SESSION = 'x-audit-session-id';
const BIZ = 'x-audit-biz-id';

const hasPrefix = (text, prefix) => {
  if (!text.startsWith(prefix)) return false;
  if (prefix.endsWith('/') || text.length === prefix.length) return true;
  return '/?#'.indexOf(text[prefix.length]) >= 0;
};

const createMatcher = targets => {
  const matchers = (Array.isArray(targets) ? targets : []).map(target => {
    if (target && typeof target.test === 'function') {
      return url => {
        if (target.global || target.sticky) target.lastIndex = 0;
        return target.test(url.href);
      };
    }
    if (typeof target !== 'string' || !target) return () => false;
    // 省略协议时沿用页面协议
    const text = target[0] !== '/' && target.indexOf('://') < 0 ? `//${target}` : target;
    const base = parseUrl(text);
    if (!base) return () => false;
    const prefix = base.pathname.replace(/\/+$/, '');
    return url => url.origin === base.origin && hasPrefix(url.pathname, prefix);
  });
  return url => matchers.some(match => safe(() => match(url), false));
};

const patch = (owner, name, create) => {
  const original = owner[name];
  if (typeof original !== 'function') return () => {};
  const wrapper = create(original);
  safe(() => {
    owner[name] = wrapper;
  });
  return () =>
    safe(() => {
      if (owner[name] === wrapper) owner[name] = original;
    });
};

export const instrumentNetwork = host => {
  const endpoint = host.endpoint;
  const endpointPath = endpoint.pathname.replace(/\/+$/, '');
  const matches = createMatcher(host.targets);
  let active = true;

  const start = (method, rawUrl, allowHeaders) =>
    safe(() => {
      if (!active || rawUrl === undefined || rawUrl === null) return null;
      const url = parseUrl(rawUrl);
      if (!url || !/^https?:$/.test(url.protocol)) return null;
      if (url.origin === endpoint.origin && hasPrefix(url.pathname, endpointPath)) return null;
      const info = host.getTrace();
      if (!info) return null;
      const firstParty = url.origin === window.location.origin || matches(url);
      const ctx = {
        method: String(method || 'GET').toUpperCase(),
        url: truncate((url.origin === window.location.origin ? '' : url.origin) + templatePath(url.pathname), 500),
        firstParty,
        sessionId: info.sessionId,
        startedAt: Date.now(),
        traceId: null,
        headers: null
      };
      if (firstParty && host.trace && allowHeaders !== false) {
        ctx.traceId = randomId();
        ctx.headers = { [TRACE]: ctx.traceId, [SESSION]: info.sessionId };
        const bizId = info.bizId === null || info.bizId === undefined ? '' : String(info.bizId);
        if (/^[\x21-\x7e][\x20-\x7e]{0,127}$/.test(bizId) && bizId.trim() === bizId) ctx.headers[BIZ] = bizId;
      }
      return ctx;
    }, null);

  const finish = (ctx, statusCode, error) =>
    safe(() => {
      if (!active || (ctx.firstParty && !error)) return;
      host.report(
        {
          method: ctx.method,
          url: ctx.url,
          statusCode: statusCode || 0,
          durationMs: Math.max(0, Date.now() - ctx.startedAt),
          error: error ? truncate(error, 200) : null
        },
        { traceId: ctx.traceId, sessionId: ctx.sessionId }
      );
    });

  const restoreFetch = patch(
    window,
    'fetch',
    original =>
      function fetch(input, init) {
        const isRequest = !!input && typeof input === 'object' && typeof input.url === 'string';
        const ctx = safe(() => start((init && init.method) || (isRequest ? input.method : 'GET'), isRequest ? input.url : input, ((init && init.mode) || (isRequest ? input.mode : '')) !== 'no-cors'), null);
        if (!ctx) return original.apply(this, arguments);
        let options = init;
        if (ctx.headers) {
          const injected = safe(() => {
            const headers = new Headers((init && init.headers) || (isRequest ? input.headers : undefined));
            Object.keys(ctx.headers).forEach(key => {
              if (!headers.has(key)) headers.set(key, ctx.headers[key]);
            });
            ctx.traceId = isId(headers.get(TRACE)) ? headers.get(TRACE) : null;
            return Object.assign({}, init, { headers });
          }, null);
          if (injected) options = injected;
          else ctx.traceId = null;
        }
        const result = options === init ? original.apply(this, arguments) : original.call(this, input, options);
        if (host.reportApi) {
          safe(() =>
            result.then(
              response => finish(ctx, response && response.status, null),
              err => {
                if (err && err.name === 'AbortError') return;
                finish(
                  ctx,
                  0,
                  safe(() => (err && (err.message || err.name)) || 'Network Error', 'Network Error')
                );
              }
            )
          );
        }
        return result;
      }
  );

  const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  const restores = [restoreFetch];
  if (proto) {
    const states = new WeakMap();
    restores.push(
      patch(
        proto,
        'open',
        original =>
          function open(method, url) {
            const result = original.apply(this, arguments);
            safe(() => states.set(this, { method, url, preset: {} }));
            return result;
          }
      ),
      patch(
        proto,
        'setRequestHeader',
        original =>
          function setRequestHeader(name, value) {
            const result = original.apply(this, arguments);
            safe(() => {
              const state = states.get(this);
              if (state) state.preset[String(name).toLowerCase()] = String(value);
            });
            return result;
          }
      ),
      patch(
        proto,
        'send',
        original =>
          function send() {
            safe(() => {
              const state = states.get(this);
              if (!state || state.sent || this.readyState !== 1) return;
              const ctx = start(state.method, state.url);
              if (!ctx) return;
              state.sent = true;
              if (ctx.headers) {
                Object.keys(ctx.headers).forEach(key => {
                  if (key in state.preset) {
                    if (key === TRACE) ctx.traceId = isId(state.preset[key]) ? state.preset[key] : null;
                  } else this.setRequestHeader(key, ctx.headers[key]);
                });
              }
              if (!host.reportApi) return;
              const xhr = this;
              const handlers = {
                load: () => done(xhr.status, null),
                error: () => done(0, 'Network Error'),
                timeout: () => done(0, 'Timeout'),
                abort: () => cleanup()
              };
              const cleanup = () => Object.keys(handlers).forEach(type => xhr.removeEventListener(type, handlers[type]));
              const done = (status, error) => {
                cleanup();
                finish(ctx, status, error);
              };
              Object.keys(handlers).forEach(type => xhr.addEventListener(type, handlers[type]));
            });
            return original.apply(this, arguments);
          }
      )
    );
  }

  return () => {
    active = false;
    restores.forEach(restore => restore());
  };
};
