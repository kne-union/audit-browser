const { webcrypto } = require('crypto');
const sdk = require('../dist/index.js');
const { ErrorBoundary } = require('../dist/react.js');

const BASE_KEYS = ['errorType', 'message', 'stack', 'source', 'lineno', 'colno'];
const ID_A = '11111111-2222-4333-8444-555555555555';
const ID_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let events;

const errorWith = stack => {
  const error = new Error('boom');
  error.stack = stack;
  return error;
};

const capture = async (error, options) => {
  events = [];
  sdk.captureError(error, options);
  await sdk.flush();
  return events[0].payload;
};

beforeEach(() => {
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  localStorage.clear();
  events = [];
  window.fetch = (url, init) => {
    if (init.body) events.push(...JSON.parse(init.body).events);
    return Promise.resolve({ status: 200, json: () => Promise.resolve({ enabled: true }) });
  };
  sdk.init({ endpoint: '/api/v1/audit', app: 'demo' });
});

afterEach(async () => {
  delete window._kneDebugIds;
  await sdk.shutdown();
});

test('keeps the original payload shape when no extra fields apply', async () => {
  const stack = 'Error: boom\n    at f (https://a.com/a.js:1:2)';
  expect(Object.keys(await capture(errorWith(stack)))).toEqual(BASE_KEYS);
  window._kneDebugIds = { 'https://a.com/other.js': ID_A };
  const error = Object.assign(errorWith(stack), { fingerprint: 'from-error', componentStack: 'from-error' });
  expect(Object.keys(await capture(error, { fingerprint: '  ', componentStack: 1, debugIds: { x: ID_A } }))).toEqual(BASE_KEYS);
  expect(Object.keys(await capture('plain', { source: 'https://a.com/other.js' }))).toEqual(BASE_KEYS);
});

test('attaches debug ids only for scripts in the stack', async () => {
  window._kneDebugIds = { 'https://a.com/a.js': ID_A, 'https://a.com/b.js?v=1': ID_B, 'https://a.com/c.js': ID_A, 'https://a.com/bad.js': 'NOT AN ID' };
  const v8 = 'Error: see https://a.com/c.js:1:1\n    at f (https://a.com/a.js:1:2)\n    at https://a.com/b.js?v=1:3:4\n    at g (https://a.com/a.js:5:6)\n    at h (https://a.com/bad.js:1:1)';
  expect((await capture(errorWith(v8))).debugIds).toEqual({ 'https://a.com/a.js': ID_A, 'https://a.com/b.js?v=1': ID_B });
  expect((await capture(errorWith('f@https://a.com/a.js:1:2'))).debugIds).toEqual({ 'https://a.com/a.js': ID_A });
});

test('attaches debug ids to automatically captured errors', async () => {
  window._kneDebugIds = { 'https://a.com/a.js': ID_A };
  window.dispatchEvent(new ErrorEvent('error', { message: 'boom', error: errorWith('Error: boom\n    at f (https://a.com/a.js:1:2)') }));
  await sdk.flush();
  expect(events.find(e => e.type === 'error').payload.debugIds).toEqual({ 'https://a.com/a.js': ID_A });
});

test('limits extra fields', async () => {
  const urls = Array.from({ length: 15 }, (_, i) => `https://a.com/${i}.js`);
  window._kneDebugIds = Object.fromEntries(urls.map(url => [url, ID_A]));
  const payload = await capture(errorWith(urls.map(url => `at f (${url}:1:1)`).join('\n')), { fingerprint: 'f'.repeat(999), componentStack: 'c'.repeat(9999) });
  expect(Object.keys(payload.debugIds)).toEqual(urls.slice(0, 10));
  expect(payload.fingerprint).toHaveLength(200);
  expect(payload.componentStack).toHaveLength(2000);
});

test('a broken registry or option does not drop the error', async () => {
  const broken = () => {
    throw new Error('getter');
  };
  Object.defineProperty(window, '_kneDebugIds', { get: broken, configurable: true });
  const payload = await capture(errorWith('at f (https://a.com/a.js:1:1)'), Object.defineProperty({ fingerprint: ' checkout ' }, 'componentStack', { get: broken }));
  expect(payload).toMatchObject({ message: 'boom', fingerprint: 'checkout' });
  expect(payload.debugIds).toBeUndefined();
});

test('ErrorBoundary truncates long component stacks and works with an older client', () => {
  const holder = window.__KNE_AUDIT_BROWSER__;
  const client = holder.client;
  const received = [];
  holder.client = { captureError: (error, options) => received.push(options) };
  try {
    const boundary = new ErrorBoundary({});
    boundary.componentDidCatch(new Error('x'), { componentStack: `\n${'y'.repeat(5000)}` });
    boundary.componentDidCatch(new Error('x'), {});
    boundary.componentDidCatch(new Error('x'));
  } finally {
    holder.client = client;
  }
  expect(received).toEqual([{ errorType: 'react', componentStack: 'y'.repeat(2000) }, { errorType: 'react' }, { errorType: 'react' }]);
});
