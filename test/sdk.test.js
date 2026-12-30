const { webcrypto } = require('crypto');
const fs = require('fs');
const path = require('path');
const sdk = require('../dist/index.js');

const HEX = /^[0-9a-f]{32}$/;
const MIN = 60 * 1000;
const opts = { endpoint: '/api/v1/audit', app: 'demo', env: 'test', release: '1.0.0' };

const reply = (body, status = 200) => Promise.resolve({ status, json: () => Promise.resolve(body) });

let config, ingest, biz, nativeFetch, visibility, online;

const calls = suffix => nativeFetch.mock.calls.filter(([url]) => String(url).endsWith(suffix));
const batches = () => calls('/ingest').map(([, init]) => JSON.parse(init.body));
const events = name => [].concat(...batches().map(b => b.events)).filter(e => !name || e.name === name);
const settle = () => jest.advanceTimersByTimeAsync(0);
const advance = ms => jest.advanceTimersByTimeAsync(ms);
const start = extra => {
  sdk.init(Object.assign({}, opts, extra));
  return settle();
};
const setVisibility = value => {
  visibility = value;
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeAll(() => {
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
  Object.defineProperty(window.navigator, 'onLine', { get: () => online, configurable: true });
});

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  document.body.innerHTML = '';
  history.replaceState(null, '', '/');
  visibility = 'visible';
  online = true;
  config = { enabled: true, sampleRate: 1 };
  ingest = () => reply({ accepted: 1, rejected: 0, resetSession: false });
  biz = () => reply({}, 200);
  nativeFetch = jest.fn((url, init) => {
    if (String(url).split('?')[0].endsWith('/client-config')) return typeof config === 'function' ? config() : reply(config);
    if (String(url).endsWith('/audit/ingest')) return ingest(init);
    return biz(url, init);
  });
  window.fetch = nativeFetch;
});

afterEach(async () => {
  await sdk.shutdown();
  jest.useRealTimers();
});

describe('lifecycle', () => {
  test('is a safe no-op before init', async () => {
    ['init', 'track', 'captureError', 'setContext', 'identify', 'resetSession', 'setConsent', 'flush', 'shutdown', 'getSessionId'].forEach(name => {
      expect(sdk.default[name]).toBe(sdk[name]);
    });
    sdk.track('a');
    sdk.captureError(new Error('x'));
    sdk.setContext({ a: 1 });
    sdk.identify('u');
    sdk.setConsent(true);
    expect(sdk.resetSession()).toBeNull();
    expect(sdk.getSessionId()).toBeNull();
    await expect(sdk.flush()).resolves.toBeUndefined();
    sdk.init();
    sdk.init({});
    expect(nativeFetch).not.toHaveBeenCalled();
  });

  test('swallows internal errors', async () => {
    const hostile = {
      get boom() {
        throw new Error('boom');
      }
    };
    await start({
      resolveRoute: () => {
        throw new Error('bad route');
      }
    });
    expect(() => {
      sdk.track('x', hostile);
      sdk.setContext(hostile);
      sdk.captureError(hostile, hostile);
      sdk.captureError(Object.create(null));
    }).not.toThrow();
    expect(events('pageview')[0].route).toBe('/');
  });

  test('main bundle does not depend on react', () => {
    ['index.js', 'index.modern.js'].forEach(file => {
      const code = fs.readFileSync(path.join(__dirname, '../dist', file), 'utf8');
      expect(code).not.toMatch(/require\(|^import |from ['"]react/m);
    });
  });

  test('multiple copies share one singleton', async () => {
    let other;
    jest.isolateModules(() => {
      other = require('../dist/index.js');
    });
    await start();
    const patched = window.fetch;
    other.init(Object.assign({}, opts, { app: 'other' }));
    expect(window.fetch).toBe(patched);
    expect(other.getSessionId()).toBe(sdk.getSessionId());
    other.track('from_other');
    await other.flush();
    expect(events('from_other')).toHaveLength(1);
    expect(batches()[0].app).toBe('demo');
  });

  test('consent gates collection and storage', async () => {
    await start({ consent: false });
    sdk.track('ignored');
    sdk.setContext({ channel: 'web' });
    await sdk.flush();
    expect(nativeFetch).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
    expect(window.fetch).toBe(nativeFetch);
    expect(sdk.getSessionId()).toBeNull();

    sdk.setConsent(true);
    await sdk.flush();
    expect(events('ignored')).toHaveLength(0);
    expect(batches()[0].context.channel).toBe('web');
    expect(localStorage.length).toBeGreaterThan(0);

    sdk.track('dropped');
    sdk.setConsent(false);
    await advance(10 * MIN);
    await sdk.flush();
    expect(events('dropped')).toHaveLength(0);
    expect(localStorage.length).toBe(0);
    expect(window.fetch).toBe(nativeFetch);
  });

  test('shutdown flushes and restores globals', async () => {
    const push = history.pushState;
    const send = XMLHttpRequest.prototype.send;
    await start();
    expect(window.fetch).not.toBe(nativeFetch);
    sdk.track('last');
    await advance(1000);
    await sdk.shutdown();
    expect(events('last')).toHaveLength(1);
    expect(events('pageleave')).toHaveLength(1);
    expect(window.fetch).toBe(nativeFetch);
    expect(history.pushState).toBe(push);
    expect(XMLHttpRequest.prototype.send).toBe(send);
    const count = nativeFetch.mock.calls.length;
    await advance(10 * MIN);
    expect(nativeFetch.mock.calls.length).toBe(count);
  });
});

describe('transport', () => {
  test('sends contract-shaped batches with absolute endpoint', async () => {
    await start({ endpoint: 'https://collect.example.com/app/x/api/v1/audit/' });
    const [url, init] = calls('/ingest')[0];
    expect(url).toBe('https://collect.example.com/app/x/api/v1/audit/ingest');
    expect(calls('/client-config')[0][0]).toBe('https://collect.example.com/app/x/api/v1/audit/client-config');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', keepalive: true });
    expect(init.headers['Content-Type']).toBe('text/plain;charset=UTF-8');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ app: 'demo', env: 'test', release: '1.0.0' });
    expect(body.visitorId).toMatch(HEX);
    expect(body.sessionId).toMatch(HEX);
    expect(typeof body.firstSeenAt).toBe('number');
    expect(body.context).toHaveProperty('screenWidth');
    expect(body.context).toHaveProperty('language');
    expect(body.events[0]).toMatchObject({ type: 'track', name: 'pageview', pageUrl: 'https://app.example.com/', route: '/', referrer: null, traceId: null, payload: {} });
    expect(body.events[0].eventId).toMatch(HEX);
  });

  test('omits clientKey everywhere when unset', async () => {
    await start({ clientKey: '' });
    expect(nativeFetch.mock.calls[0][0]).toBe('/api/v1/audit/client-config');
    expect('clientKey' in batches()[0]).toBe(false);
    expect(Object.keys(localStorage).sort()).toEqual(['kne_audit:demo:session', 'kne_audit:demo:visitor']);
  });

  test('sends clientKey and isolates storage by it', async () => {
    await start();
    const legacy = sdk.getSessionId();
    await sdk.shutdown();
    nativeFetch.mockClear();

    config = { code: 0, data: { enabled: true, configInterval: 10000 } };
    await start({ clientKey: 'pub_a/b&c' });
    await advance(10000);
    const configs = nativeFetch.mock.calls.map(([url]) => url).filter(url => url.includes('/client-config'));
    expect(configs).toEqual(['/api/v1/audit/client-config?clientKey=pub_a%2Fb%26c', '/api/v1/audit/client-config?clientKey=pub_a%2Fb%26c']);
    expect(batches()[0].clientKey).toBe('pub_a/b&c');
    const first = sdk.getSessionId();
    expect(first).not.toBe(legacy);
    expect(localStorage.getItem('kne_audit:pub_a%2Fb%26c:demo:session')).toContain(first);
    expect(localStorage.getItem('kne_audit:pub_a%2Fb%26c:demo:visitor')).toBeTruthy();
    await sdk.shutdown();

    config = { enabled: true };
    await start({ clientKey: 'pub_other' });
    expect(sdk.getSessionId()).not.toBe(first);
    await sdk.shutdown();
    await start({ clientKey: 'pub_a/b&c' });
    expect(sdk.getSessionId()).toBe(first);
  });

  test('buffers and batches with size limits', async () => {
    config.batchSize = 500;
    await start();
    sdk.track('a');
    expect(events('a')).toHaveLength(0);
    await advance(5000);
    expect(events('a')).toHaveLength(1);
    for (let i = 0; i < 120; i++) sdk.track('b');
    const big = {};
    for (let i = 0; i < 20; i++) big[`k${i}`] = '审'.repeat(500);
    for (let i = 0; i < 6; i++) sdk.track('big', big);
    await sdk.flush();
    expect(events('b')).toHaveLength(120);
    expect(events('big')).toHaveLength(6);
    calls('/ingest').forEach(([, init]) => {
      expect(Buffer.byteLength(init.body)).toBeLessThan(60 * 1024);
      expect(JSON.parse(init.body).events.length).toBeLessThanOrEqual(50);
    });
  });

  test('flushes when hidden', async () => {
    await start();
    sdk.track('hidden');
    setVisibility('hidden');
    expect(events('hidden')).toHaveLength(1);
  });

  test('does not send an empty batch after queued events are dropped', async () => {
    online = false;
    await start();
    sdk.track('drop-me');
    await sdk.shutdown();
    online = true;
    config = { enabled: true, sampleRate: 0 };
    await start();
    setVisibility('hidden');
    await settle();
    expect(batches().every(batch => batch.events.length > 0)).toBe(true);
  });

  test.each([429, 503, 0])('retries %s with the same eventId', async status => {
    await start();
    ingest = () => (status ? reply(null, status) : Promise.reject(new TypeError('offline')));
    sdk.track('retry');
    await sdk.flush();
    expect(events('retry')).toHaveLength(1);
    await advance(2000);
    expect(events('retry')).toHaveLength(2);
    await advance(5 * MIN - 10000);
    const sent = events('retry');
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map(e => e.eventId)).size).toBe(1);
  });

  test('drops 4xx', async () => {
    await start();
    ingest = () => reply(null, 400);
    sdk.track('bad');
    await sdk.flush();
    await advance(60000);
    expect(events('bad')).toHaveLength(1);
  });

  test('caches offline events with a limit and survives reload', async () => {
    await start({ autoTrack: false });
    online = false;
    for (let i = 0; i < 300; i++) sdk.track('queued', { i });
    await sdk.flush();
    expect(events()).toHaveLength(0);
    await sdk.shutdown();
    await start({ autoTrack: false });
    online = true;
    window.dispatchEvent(new Event('online'));
    await sdk.flush();
    expect(events('queued')).toHaveLength(200);
    expect(events('queued')[0].payload.i).toBe(100);
    expect(Object.keys(localStorage).join()).not.toContain('queue');
  });

  test('falls back to defaults when config fails', async () => {
    config = () => new Promise(() => {});
    await start();
    expect(events()).toHaveLength(0);
    await advance(3000);
    expect(events('pageview')).toHaveLength(1);
  });

  test('shutdown before config arrives still sends', async () => {
    config = () => new Promise(() => {});
    await start();
    await sdk.shutdown();
    expect(events('pageview')).toHaveLength(1);
  });

  test('remote switch disables and re-enables collection', async () => {
    config = { code: 0, data: { enabled: false, configInterval: 10000 } };
    await start();
    sdk.track('off');
    await window.fetch('/api/x');
    await sdk.flush();
    expect(events()).toHaveLength(0);
    expect(calls('/api/x')[0][1]).toBeUndefined();
    config = { code: 0, data: { enabled: true } };
    await advance(10000);
    sdk.track('on');
    await sdk.flush();
    expect(events().map(e => e.name)).toEqual(['on']);
  });

  test('samples by session', async () => {
    localStorage.setItem('kne_audit:demo:session', JSON.stringify({ id: 'c'.repeat(32), activeAt: Date.now() }));
    config.sampleRate = 0.5;
    await start();
    sdk.track('out');
    await sdk.flush();
    expect(events()).toHaveLength(0);
    localStorage.setItem('kne_audit:demo:session', JSON.stringify({ id: '1'.repeat(32), activeAt: Date.now() }));
    sdk.track('in');
    await sdk.flush();
    expect(events().map(e => e.name)).toEqual(['in']);
  });
});

describe('session', () => {
  test('persists visitor and session across reloads', async () => {
    await start();
    const id = sdk.getSessionId();
    await sdk.shutdown();
    jest.setSystemTime(Date.now() + 10 * MIN);
    await start();
    expect(sdk.getSessionId()).toBe(id);
    jest.setSystemTime(Date.now() + 31 * MIN);
    sdk.track('later');
    await sdk.flush();
    expect(sdk.getSessionId()).not.toBe(id);
    const all = batches();
    expect(all[all.length - 1].visitorId).toBe(all[0].visitorId);
    expect(all[all.length - 1].firstSeenAt).toBe(all[0].firstSeenAt);
  });

  test('presence does not extend the session', async () => {
    await start();
    const id = sdk.getSessionId();
    const saved = localStorage.getItem('kne_audit:demo:session');
    await advance(40 * MIN);
    expect(events('presence').length).toBeGreaterThan(30);
    expect(localStorage.getItem('kne_audit:demo:session')).toBe(saved);
    document.body.click();
    expect(sdk.getSessionId()).not.toBe(id);
  });

  test('activity extends the session', async () => {
    await start();
    const id = sdk.getSessionId();
    jest.setSystemTime(Date.now() + 20 * MIN);
    document.dispatchEvent(new Event('keydown'));
    jest.setSystemTime(Date.now() + 20 * MIN);
    expect(sdk.getSessionId()).toBe(id);
  });

  test('shares session across tabs', async () => {
    await start();
    const other = 'ab'.repeat(16);
    localStorage.setItem('kne_audit:demo:session', JSON.stringify({ id: other, activeAt: Date.now() }));
    expect(sdk.getSessionId()).toBe(other);
  });

  test('manual reset keeps pending events in the old session', async () => {
    await start();
    const id = sdk.getSessionId();
    sdk.identify('alice');
    sdk.track('before');
    const next = sdk.resetSession();
    sdk.track('after');
    await sdk.flush();
    const all = batches();
    expect(all.find(b => b.events[0].name === 'before')).toMatchObject({ sessionId: id, context: { label: 'alice' } });
    expect(all.find(b => b.events[0].name === 'after')).toMatchObject({ sessionId: next, context: { label: null } });
  });

  test('handles resetSession response including wrapped form', async () => {
    await start();
    const id = sdk.getSessionId();
    ingest = () => reply({ code: 0, data: { accepted: 1, rejected: 0, resetSession: true } });
    sdk.track('x');
    await sdk.flush();
    const next = sdk.getSessionId();
    expect(next).not.toBe(id);

    sdk.track('y');
    const manual = sdk.resetSession();
    await sdk.flush();
    expect(sdk.getSessionId()).toBe(manual);
  });
});
