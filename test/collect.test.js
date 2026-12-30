const { webcrypto } = require('crypto');
const sdk = require('../dist/index.js');

const HEX = /^[0-9a-f]{32}$/;

class FakeHeaders {
  constructor(init) {
    this.map = {};
    if (init instanceof FakeHeaders) Object.assign(this.map, init.map);
    else Object.keys(init || {}).forEach(key => this.set(key, init[key]));
  }
  get(key) {
    return this.has(key) ? this.map[key.toLowerCase()] : null;
  }
  has(key) {
    return key.toLowerCase() in this.map;
  }
  set(key, value) {
    this.map[key.toLowerCase()] = String(value);
  }
}

class FakeXHR extends EventTarget {
  open(method, url) {
    Object.assign(this, { method, url, headers: {}, readyState: 1, status: 0 });
  }
  setRequestHeader(key, value) {
    const name = key.toLowerCase();
    this.headers[name] = this.headers[name] ? `${this.headers[name]}, ${value}` : value;
  }
  send() {
    this.readyState = 2;
  }
  finish(type, status = 0) {
    this.status = status;
    this.readyState = 4;
    this.dispatchEvent(new Event(type));
  }
}

const reply = (body, status = 200) => Promise.resolve({ status, json: () => Promise.resolve(body) });
let sent, biz, visibility;
const named = name => sent.reduce((list, e) => list.concat(e.events.filter(x => x.name === name)), []);
const typed = type => sent.reduce((list, e) => list.concat(e.events.filter(x => x.type === type)), []);
const start = async extra => {
  sdk.init(Object.assign({ endpoint: '/api/v1/audit', app: 'demo' }, extra));
  await sdk.flush();
};
const advance = ms => jest.setSystemTime(Date.now() + ms);
const setVisibility = value => {
  visibility = value;
  document.dispatchEvent(new Event('visibilitychange'));
};
const fireError = (message, filename, error) => window.dispatchEvent(new ErrorEvent('error', { message, filename, lineno: 3, colno: 4, error }));
const reject = reason => {
  const event = new Event('unhandledrejection');
  event.reason = reason;
  window.dispatchEvent(event);
};

beforeAll(() => {
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  Object.defineProperty(document, 'visibilityState', { get: () => visibility, configurable: true });
  window.Headers = FakeHeaders;
  window.XMLHttpRequest = FakeXHR;
});

beforeEach(() => {
  jest.useFakeTimers();
  localStorage.clear();
  document.body.innerHTML = '';
  history.replaceState(null, '', '/');
  visibility = 'visible';
  sent = [];
  biz = jest.fn(() => reply({}));
  window.fetch = (url, init) => {
    if (url === '/api/v1/audit/client-config') return reply({ enabled: true });
    if (url === '/api/v1/audit/ingest') {
      sent.push(JSON.parse(init.body));
      return reply({ accepted: 1 });
    }
    return biz(url, init);
  };
});

afterEach(async () => {
  await sdk.shutdown();
  jest.useRealTimers();
});

describe('pageview', () => {
  test('tracks SPA navigation without duplicates', async () => {
    await start();
    advance(1000);
    history.pushState(null, '', '/users/123');
    history.replaceState(null, '', '/users/123?tab=2');
    history.pushState(null, '', '/users/123#section');
    history.replaceState(null, '', '/settings');
    advance(500);
    history.back();
    jest.advanceTimersByTime(50);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await sdk.flush();
    expect(named('pageview').map(e => e.route)).toEqual(['/', '/users/:id', '/settings', '/users/:id']);
    expect(named('pageview')[1].referrer).toBe('https://app.example.com/');
    expect(named('pageleave')[0].payload).toEqual({ durationMs: 1000 });
  });

  test('handles hash routes', async () => {
    history.replaceState(null, '', '/#/home');
    await start();
    history.replaceState(null, '', '/#/orders/9');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    // 直接修改地址不会经过 pushState，用来验证 hashchange 本身
    History.prototype.replaceState.call(history, null, '', '/#/profile');
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    History.prototype.replaceState.call(history, null, '', '/#/help');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await sdk.flush();
    expect(named('pageview').map(e => e.route)).toEqual(['/#/home', '/#/orders/:id', '/#/profile', '/#/help']);
  });

  test('uses resolveRoute', async () => {
    history.replaceState(null, '', '/p?id=1');
    await start({ resolveRoute: loc => `/page/${new URLSearchParams(loc.search).get('id')}` });
    history.pushState(null, '', '/p?id=1&x=1');
    history.pushState(null, '', '/p?id=2');
    await sdk.flush();
    expect(named('pageview').map(e => e.route)).toEqual(['/page/1', '/page/2']);
  });

  test('counts only visible time and caps it', async () => {
    await start();
    advance(2000);
    setVisibility('hidden');
    advance(60000);
    setVisibility('visible');
    advance(3000);
    history.pushState(null, '', '/next');
    advance(45 * 60000);
    window.dispatchEvent(new Event('pagehide'));
    await sdk.flush();
    expect(named('pageleave').map(e => [e.route, e.payload.durationMs])).toEqual([
      ['/', 5000],
      ['/next', 1800000]
    ]);
  });

  test('keeps landing utm for the session and redacts secrets', async () => {
    history.replaceState(null, '', '/landing?utm_source=google&utm_medium=cpc&utm_campaign=spring&token=abc');
    await start();
    history.pushState(null, '', '/other');
    await sdk.flush();
    await sdk.shutdown();
    await start();
    sent.forEach(b => expect(b.context).toMatchObject({ utmSource: 'google', utmMedium: 'cpc', utmCampaign: 'spring' }));
    expect(sent[0].events[0].pageUrl).toContain('token=[REDACTED]');
  });
});

describe('events', () => {
  test('limits custom props', async () => {
    await start();
    const props = { nested: { a: 1 }, list: [1] };
    for (let i = 0; i < 30; i++) props[`p${i}`] = i;
    sdk.track('custom', props);
    await sdk.flush();
    expect(Object.keys(named('custom')[0].payload)).toHaveLength(20);
    expect(named('custom')[0].payload.nested).toBeUndefined();
  });

  test('records only the data-audit value on click', async () => {
    document.body.innerHTML = '<button data-audit="save_order"><span id="in">保存订单</span></button><button id="plain">x</button>';
    await start();
    document.getElementById('in').click();
    document.getElementById('plain').click();
    await sdk.flush();
    expect(named('click').map(e => e.payload)).toEqual([{ target: 'save_order' }]);
    expect(JSON.stringify(sent)).not.toContain('保存订单');
  });

  test('collects errors and skips extension noise', async () => {
    await start();
    fireError('bad', 'https://app.example.com/main.js?v=1', new TypeError('bad'));
    fireError('ext', 'chrome-extension://abc/content.js');
    const ext = new Error('ext2');
    ext.stack = 'Error: ext2\n    at f (moz-extension://abc/x.js:1:1)';
    reject(ext);
    reject('nope');
    const img = document.createElement('img');
    img.src = 'https://cdn.example.com/a.png';
    document.body.appendChild(img);
    for (let i = 0; i < 10; i++) img.dispatchEvent(new Event('error'));
    sdk.captureError(new RangeError('manual'), { errorType: 'api', traceId: 'a'.repeat(32) });
    await sdk.flush();
    const errors = typed('error');
    expect(errors).toHaveLength(8);
    expect(errors[0]).toMatchObject({ name: 'TypeError', payload: { errorType: 'js', message: 'bad', lineno: 3, colno: 4 } });
    expect(errors[1].payload).toMatchObject({ errorType: 'promise', message: 'nope' });
    expect(errors[2].payload).toMatchObject({ errorType: 'resource', source: 'https://cdn.example.com/a.png' });
    expect(errors[7]).toMatchObject({ name: 'RangeError', traceId: 'a'.repeat(32), payload: { errorType: 'api' } });
  });

  test('samples performance separately from other events', async () => {
    localStorage.setItem('kne_audit:demo:session', JSON.stringify({ id: 'c'.repeat(32), activeAt: Date.now() }));
    performance.getEntriesByType = type => (type === 'resource' ? [{ name: 'https://cdn.example.com/a.js', initiatorType: 'script', startTime: 1, duration: 5 }] : []);
    window.fetch = (url, init) => {
      if (url === '/api/v1/audit/client-config') return reply({ enabled: true, perfSampleRate: 0.5 });
      if (url === '/api/v1/audit/ingest') {
        sent.push(JSON.parse(init.body));
        return reply({ accepted: 1 });
      }
      return biz(url, init);
    };
    await start();
    sdk.track('kept');
    await sdk.flush();
    expect(typed('perf')).toHaveLength(0);
    expect(typed('track').map(e => e.name)).toContain('kept');
    localStorage.setItem('kne_audit:demo:session', JSON.stringify({ id: '1'.repeat(32), activeAt: Date.now() }));
    await sdk.flush();
  });

  test('autoTrack can disable collectors', async () => {
    await start({ autoTrack: { pageview: false, error: false, trace: false, perf: false, resource: false, api: false, click: false, presence: false } });
    fireError('x', 'https://app.example.com/a.js');
    await window.fetch('/api/x');
    await sdk.flush();
    expect(sent).toHaveLength(0);
    expect(biz.mock.calls[0][1]).toBeUndefined();
  });

  test('reports navigation and resource performance', async () => {
    const entries = {
      navigation: [{ responseStart: 40, requestStart: 10, domContentLoadedEventEnd: 180, loadEventEnd: 420, duration: 420 }],
      paint: [
        { name: 'first-paint', startTime: 90 },
        { name: 'first-contentful-paint', startTime: 110 }
      ],
      resource: [
        { name: 'https://cdn.example.com/app.js?v=1', initiatorType: 'script', startTime: 20, duration: 80, encodedBodySize: 20480 },
        { name: 'https://other.example.com/lib.js', initiatorType: 'script', startTime: 25, duration: 60, encodedBodySize: 0 },
        { name: 'https://app.example.com/api/orders', initiatorType: 'fetch', startTime: 50, duration: 30 },
        { name: 'https://app.example.com/api/v1/audit/ingest', initiatorType: 'script', startTime: 5, duration: 12 }
      ]
    };
    performance.getEntriesByType = type => entries[type] || [];
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
    await start();
    const img = document.createElement('img');
    img.src = 'https://cdn.example.com/missing.png';
    document.body.appendChild(img);
    img.dispatchEvent(new Event('error'));
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
    window.dispatchEvent(new Event('load'));
    const landing = window.location.pathname;
    window.history.pushState({}, '', '/after-landing');
    advance(5000);
    await sdk.flush();
    const navigation = typed('perf').find(item => item.name === 'navigation');
    const resources = typed('perf').filter(item => item.name === 'resources');
    const items = resources.reduce((list, item) => list.concat(item.payload.items), []);
    expect(navigation.payload).toMatchObject({ ttfb: 30, fp: 90, fcp: 110, domReady: 180, load: 420 });
    expect(new URL(navigation.pageUrl).pathname).toBe(landing);
    expect(navigation.route).not.toBe('/after-landing');
    expect(resources.reduce((sum, item) => sum + item.payload.calls, 0)).toBe(3);
    expect(resources.reduce((sum, item) => sum + item.payload.errors, 0)).toBe(1);
    expect(items.map(item => item.url).sort()).toEqual(['https://cdn.example.com/app.js', 'https://cdn.example.com/missing.png', 'https://other.example.com/lib.js']);
    expect(items.find(item => item.url.endsWith('/app.js')).bytes).toBe(20480);
    expect(items.find(item => item.url.endsWith('/lib.js')).bytes).toBeNull();
  });

  test('keeps counting resources after the dedupe cap', async () => {
    performance.getEntriesByType = () => [];
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
    await start();
    const observers = [];
    window.PerformanceObserver = class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    };
    await sdk.shutdown();
    await start();
    const resourceObserver = observers.find(item => item.callback);
    const entries = Array.from({ length: 401 }, (_, i) => ({ name: `https://cdn.example.com/f${i}.js`, initiatorType: 'script', startTime: i + 1, duration: 10, encodedBodySize: 10 }));
    resourceObserver.callback({ getEntries: () => entries });
    await sdk.flush();
    const resources = typed('perf').filter(item => item.name === 'resources');
    expect(resources.reduce((sum, item) => sum + item.payload.calls, 0)).toBe(401);
    expect(resources.reduce((list, item) => list.concat(item.payload.items), []).length).toBeLessThanOrEqual(50);
    const img = document.createElement('img');
    img.src = 'https://cdn.example.com/missing.png';
    document.body.appendChild(img);
    img.dispatchEvent(new Event('error'));
    img.dispatchEvent(new Event('error'));
    await sdk.flush();
    expect(typed('perf').filter(item => item.name === 'resources').reduce((sum, item) => sum + item.payload.errors, 0)).toBe(1);
  });

  test('does not send navigation when hidden before load', async () => {
    performance.getEntriesByType = type => (type === 'navigation' ? [{ responseStart: 20, requestStart: 5, domContentLoadedEventEnd: 40, loadEventEnd: 80, duration: 80 }] : []);
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
    await start();
    setVisibility('hidden');
    await sdk.flush();
    expect(typed('perf').some(item => item.name === 'navigation')).toBe(false);
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
    window.dispatchEvent(new Event('load'));
    setVisibility('visible');
    advance(5000);
    await sdk.flush();
    expect(typed('perf').find(item => item.name === 'navigation').payload.load).toBe(80);
  });

  test('freezes LCP after the first interaction and keeps a late LCP', async () => {
    const handlers = {};
    window.PerformanceObserver = class {
      constructor(callback) {
        this.callback = callback;
      }
      observe({ type }) {
        handlers[type] = this.callback;
      }
      disconnect() {}
    };
    performance.getEntriesByType = type => (type === 'navigation' ? [{ responseStart: 20, requestStart: 5, domContentLoadedEventEnd: 40, loadEventEnd: 80, duration: 80 }] : []);
    Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
    await start();
    handlers['largest-contentful-paint']({ getEntries: () => [{ startTime: 120 }] });
    window.dispatchEvent(new Event('pointerdown'));
    handlers['largest-contentful-paint']({ getEntries: () => [{ startTime: 9000 }] });
    await sdk.flush();
    expect(typed('perf').find(item => item.name === 'navigation').payload.lcp).toBe(120);

    await sdk.shutdown();
    sent = [];
    await start();
    advance(8000);
    handlers['largest-contentful-paint']({ getEntries: () => [{ startTime: 7600 }] });
    advance(7000);
    await sdk.flush();
    expect(typed('perf').find(item => item.name === 'navigation').payload.lcp).toBe(7600);
  });
});

describe('network', () => {
  test('injects headers only into allowed fetch requests', async () => {
    await start({ tracePropagationTargets: ['https://api.example.com', /^https:\/\/gw\./] });
    sdk.setContext({ bizId: 'biz-1' });
    const init = { method: 'post', headers: { a: '1' } };
    await window.fetch('/api/orders', init);
    await window.fetch({ url: 'https://api.example.com/v1', method: 'GET', headers: new FakeHeaders({ b: '2' }) });
    await window.fetch('https://gw.example.com/x');
    await window.fetch('https://api.example.com.evil.io/items/42?token=1');
    await window.fetch('/api/v1/audit/overview');
    const [first, second, third, fourth, fifth] = biz.mock.calls.map(c => (c[1] || {}).headers);
    expect(first.get('a')).toBe('1');
    expect(first.get('x-audit-trace-id')).toMatch(HEX);
    expect(first.get('x-audit-session-id')).toBe(sdk.getSessionId());
    expect(first.get('x-audit-biz-id')).toBe('biz-1');
    expect(init.headers).toEqual({ a: '1' });
    expect(second.get('b')).toBe('2');
    expect(second.get('x-audit-trace-id')).toMatch(HEX);
    expect(third.get('x-audit-trace-id')).toMatch(HEX);
    expect(fourth).toBeUndefined();
    expect(fifth).toBeUndefined();
    await sdk.flush();
    expect(typed('client_api')).toHaveLength(1);
    expect(typed('client_api')[0]).toMatchObject({
      name: 'GET https://api.example.com.evil.io/items/:id',
      payload: { method: 'GET', url: 'https://api.example.com.evil.io/items/:id', statusCode: 200, durationMs: 0, error: null }
    });
  });

  test('reports network failures and preserves rejections', async () => {
    await start();
    const failure = new TypeError('Failed to fetch');
    biz.mockImplementationOnce(() => Promise.reject(failure));
    await expect(window.fetch('/api/fail')).rejects.toBe(failure);
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    biz.mockImplementationOnce(() => Promise.reject(abort));
    await expect(window.fetch('/api/abort')).rejects.toBe(abort);
    biz.mockImplementationOnce(() => reply({}, 500));
    await window.fetch('/api/500');
    await sdk.flush();
    expect(typed('client_api')).toHaveLength(1);
    expect(typed('client_api')[0].traceId).toBe(biz.mock.calls[0][1].headers.get('x-audit-trace-id'));
    expect(typed('client_api')[0].payload).toMatchObject({ url: '/api/fail', statusCode: 0, error: 'Failed to fetch' });
  });

  test('instruments XMLHttpRequest', async () => {
    await start();
    const xhr = (method, url, preset) => {
      const x = new window.XMLHttpRequest();
      x.open(method, url);
      if (preset) x.setRequestHeader('X-Audit-Trace-Id', preset);
      x.send();
      return x;
    };
    const ok = xhr('GET', '/api/a');
    expect(ok.headers['x-audit-trace-id']).toMatch(HEX);
    ok.finish('load', 200);
    expect(xhr('GET', '/api/b', 'b'.repeat(32)).headers['x-audit-trace-id']).toBe('b'.repeat(32));
    xhr('POST', '/api/c').finish('timeout');
    const third = xhr('GET', 'https://cdn.other.com/data');
    expect(third.headers).toEqual({});
    advance(30);
    third.finish('load', 404);
    await sdk.flush();
    expect(typed('client_api').map(e => e.payload)).toEqual([
      { method: 'POST', url: '/api/c', statusCode: 0, durationMs: 0, error: 'Timeout' },
      { method: 'GET', url: 'https://cdn.other.com/data', statusCode: 404, durationMs: 30, error: null }
    ]);
  });
});
