const { webcrypto } = require('crypto');
const fs = require('fs');
const path = require('path');
const sdk = require('../dist/index.js');

const source = fs.readFileSync(path.join(__dirname, '../dist/audit.global.js'), 'utf8');
const opts = { endpoint: '/api/v1/audit', app: 'demo' };
// 以普通脚本方式执行，得到挂在全局的 KneAudit
const load = () => new Function(`${source}\nreturn KneAudit;`)();

let events;

beforeEach(() => {
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  localStorage.clear();
  events = [];
  window.fetch = jest.fn((url, init) => {
    if (init && init.body) events.push(...JSON.parse(init.body).events);
    return Promise.resolve({ status: 200, json: () => Promise.resolve({ enabled: true }) });
  });
});

afterEach(() => sdk.shutdown());

test('exposes every method on KneAudit', () => {
  const global = load();
  Object.keys(sdk.default).forEach(name => expect(typeof global[name]).toBe('function'));
});

test('captures errors right after init and shares the instance with the module build', async () => {
  const global = load();
  global.init(opts);
  window.dispatchEvent(new ErrorEvent('error', { message: 'early', error: new Error('early') }));

  const sessionId = global.getSessionId();
  expect(sessionId).toMatch(/^[0-9a-f]{32}$/);
  sdk.init(Object.assign({}, opts, { app: 'other' }));
  expect(sdk.getSessionId()).toBe(sessionId);
  expect(load().getSessionId()).toBe(sessionId);

  sdk.track('from_module');
  await global.flush();
  expect(events.map(e => e.name)).toEqual(['pageview', 'Error', 'from_module']);
});
