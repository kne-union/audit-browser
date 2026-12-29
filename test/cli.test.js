/**
 * @jest-environment node
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const zlib = require('zlib');
const { execFile } = require('child_process');
const { SourceMap } = require('module');
const { run, shiftMappings } = require('../bin/cli.js');

// 首行：列 0 -> a.js 第 1 行，列 20 -> a.js 第 2 行；次行：列 2 -> a.js 第 3 行
const MAPPINGS = 'AAAA,oBACA;EACA';
const CODE = `var a='中文';${' '.repeat(9)}globalThis.hit=1;\n  globalThis.two=2;\n`;

let dir, server, requests, handler, active, peak, output, endpoint;

const put = (name, content) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const read = name => fs.readFileSync(path.join(dir, name), 'utf8');
const readMap = name => JSON.parse(read(`${name}.map`));
const addScript = (name, code = CODE, extra = {}) => {
  put(name, code);
  put(`${name}.map`, JSON.stringify(Object.assign({ version: 3, sources: ['a.js'], names: [], mappings: MAPPINGS }, extra)));
};
const log = { info: m => output.push(m), warn: m => output.push(m), error: m => output.push(m) };
const cli = (args, env = { AUDIT_SOURCEMAP_KEY: 'secret-key' }) => run(args, { env, log, retryDelay: 1 });
const upload = (...extra) => cli(['upload', dir, '--endpoint', endpoint, '--release', '1.0.0', ...extra]);
const json = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const execute = (name, context = {}, filename = `https://cdn.example.com/${name}`) => {
  const ctx = vm.createContext(Object.assign({}, context));
  ctx.self = ctx;
  vm.runInContext(read(name), ctx, { filename });
  return ctx;
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kne-audit-'));
  requests = [];
  output = [];
  active = peak = 0;
  handler = (req, res, body) => json(res, { id: 'x', file: body.file });
  server = http.createServer((req, res) => {
    let raw = '';
    active++;
    peak = Math.max(peak, active);
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push({ url: req.url, method: req.method, headers: req.headers, body });
      setTimeout(() => {
        active--;
        handler(req, res, body);
      }, 5);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}/api/v1/audit/`;
});

afterEach(async () => {
  server.closeAllConnections && server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('inject', () => {
  test('injects once and compensates first-line columns', async () => {
    addScript('js/main.js', `${CODE}//# sourceMappingURL=main.js.map\n`);
    expect(await cli(['inject', dir])).toBe(0);
    const code = read('js/main.js');
    const map = readMap('js/main.js');
    expect(map.debug_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(code.split('\n')).toHaveLength(5);
    expect(code).toContain(`//# debugId=${map.debug_id}\n//# sourceMappingURL=main.js.map\n`);

    const consumer = new SourceMap(map);
    const col = code.indexOf('globalThis.hit');
    expect(code.indexOf('var a')).toBe(col - 20);
    expect(consumer.findEntry(0, col)).toMatchObject({ generatedColumn: col, originalLine: 1 });
    expect(consumer.findEntry(0, col - 20).originalLine).toBe(0);
    expect(consumer.findEntry(1, 2)).toMatchObject({ generatedColumn: 2, originalLine: 2 });

    const snapshot = read('js/main.js.map');
    expect(await cli(['inject', dir])).toBe(0);
    expect(read('js/main.js')).toBe(code);
    expect(read('js/main.js.map')).toBe(snapshot);
  });

  test('handles edge mappings', () => {
    expect(shiftMappings('', 10)).toBe('');
    expect(shiftMappings(';AAAA', 10)).toBe(';AAAA');
    expect(shiftMappings('A', 16)).toBe('gB');
    expect(new SourceMap({ version: 3, sources: ['a'], names: [], mappings: shiftMappings('oBAAA', 70000) }).findEntry(0, 70020).generatedColumn).toBe(70020);
  });

  test('registers the script url from currentScript or the stack', async () => {
    addScript('a.js', '!function(){}()');
    addScript('b.mjs', 'var b=1');
    await cli(['inject', dir]);
    const a = readMap('a.js').debug_id;
    const b = readMap('b.mjs').debug_id;
    const document = { currentScript: { src: 'https://cdn.example.com/current.js' } };
    expect(execute('a.js', { document })._kneDebugIds).toEqual({ 'https://cdn.example.com/current.js': a });
    const registry = { other: '1' };
    expect(execute('a.js', { document: { currentScript: null }, _kneDebugIds: registry })._kneDebugIds).toEqual({ other: '1', 'https://cdn.example.com/a.js': a });
    expect(execute('b.mjs', { document })._kneDebugIds).toEqual({ 'https://cdn.example.com/b.mjs': b });
    for (const stack of ['global code@https://x.com/@s/a.js:1:20\n', '@https://x.com/@s/a.js:1:20\n', 'Error\n    at fn (https://x.com/@s/a.js:1:20)']) {
      const FakeError = function () {
        this.stack = stack;
      };
      expect(execute('a.js', { Error: FakeError })._kneDebugIds).toEqual({ 'https://x.com/@s/a.js': a });
    }
  });

  test('never breaks the host script', async () => {
    addScript('a.js', 'globalThis.ok=1');
    await cli(['inject', dir]);
    expect(execute('a.js').ok).toBe(1);
    expect(execute('a.js', { _kneDebugIds: Object.freeze({}) }).ok).toBe(1);
    expect(execute('a.js', {}, '<anonymous>').ok).toBe(1);
    expect(require(path.join(dir, 'a.js'))).toEqual({});
  });

  test('keeps strict mode directives', async () => {
    const probe = 'globalThis.strict=(function(){return this===undefined})()';
    addScript('a.js', `/*! banner */"use strict";${probe}`);
    addScript('b.js', `// banner\n'use strict'\n${probe}`);
    await cli(['inject', dir]);
    expect(read('a.js').startsWith('/*! banner */"use strict";;(function')).toBe(true);
    expect(execute('a.js').strict).toBe(true);
    expect(execute('b.js').strict).toBe(true);
    expect(read('b.js').split('\n')[0]).toMatch(/^'use strict';.*\/\/ banner$/);
    expect(await cli(['inject', dir])).toBe(0);
  });

  test('a composed concatenated script is left untouched', async () => {
    addScript('a.js');
    await cli(['inject', dir]);
    const composed = `var pre=1;${read('a.js')}`;
    put('a.js', composed);
    expect(await cli(['inject', dir])).toBe(0);
    expect(read('a.js')).toBe(composed);
  });

  test('skips indexed maps and refuses mismatched ones', async () => {
    put('i.js', CODE);
    put('i.js.map', JSON.stringify({ version: 3, sections: [] }));
    put('orphan.js.map', JSON.stringify({ version: 3, sources: [], names: [], mappings: MAPPINGS }));
    expect(await cli(['inject', dir])).toBe(0);
    expect(read('i.js')).toBe(CODE);
    expect(output).toHaveLength(2);
    addScript('a.js');
    await cli(['inject', dir]);
    put('a.js.map', JSON.stringify({ version: 3, sources: [], names: [], mappings: MAPPINGS }));
    expect(await cli(['inject', dir])).toBe(1);
  });
});

describe('upload', () => {
  test('uploads every js map through the executable entry', async () => {
    addScript('static/js/main.js', CODE, { debug_id: 'abcdef12-3456' });
    addScript('m.mjs');
    addScript('c.cjs');
    put('style.css.map', '{}');
    const raw = read('static/js/main.js.map');
    const args = [path.join(__dirname, '../bin/cli.js'), 'upload', dir, '--endpoint', endpoint, '--release', '1.0.0', '--app', 'demo', '--url-prefix', '/assets/', '--remove'];
    await new Promise((resolve, reject) => execFile(process.execPath, args, { env: Object.assign({}, process.env, { AUDIT_SOURCEMAP_KEY: 'secret-key' }) }, err => (err ? reject(err) : resolve())));
    expect(requests.map(r => r.body.file).sort()).toEqual(['/assets/c.cjs', '/assets/m.mjs', '/assets/static/js/main.js']);
    const req = requests.find(r => r.body.file.endsWith('main.js'));
    expect(req).toMatchObject({ method: 'POST', url: '/api/v1/audit/sourcemap/push', body: { app: 'demo', release: '1.0.0', debugId: 'abcdef12-3456' } });
    expect(req.headers.authorization).toBe('Bearer secret-key');
    expect(zlib.gunzipSync(Buffer.from(req.body.contentGzip, 'base64')).toString()).toBe(raw);
    expect(fs.readdirSync(dir).sort()).toEqual(['c.cjs', 'm.mjs', 'static', 'style.css.map']);
  });

  test('injects before uploading and limits concurrency', async () => {
    for (let i = 0; i < 10; i++) addScript(`${i}.js`, `var v=${i};`);
    handler = (req, res, body) => json(res, { code: 0, data: { file: body.file }, msg: 'ok' });
    expect(await upload('--inject', '--key', 'flag-key')).toBe(0);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    const ids = new Set(requests.map(r => r.body.debugId));
    expect(ids.size).toBe(10);
    requests.forEach(r => {
      expect(r.headers.authorization).toBe('Bearer flag-key');
      expect(r.body).not.toHaveProperty('app');
      expect(read(r.body.file)).toContain(r.body.debugId);
    });
  });

  test('retries 5xx and 429', async () => {
    addScript('a.js');
    handler = (req, res) => {
      if (requests.length === 1) json(res, { message: 'busy' }, 503);
      else if (requests.length === 2) json(res, { message: 'slow down' }, 429);
      else if (requests.length === 3) json(res, { code: 500, msg: 'oops' });
      else json(res, { code: 0, data: {} });
    };
    expect(await upload()).toBe(0);
    expect(requests).toHaveLength(4);
    requests = [];
    handler = (req, res) => json(res, {}, 502);
    expect(await upload()).toBe(1);
    expect(requests).toHaveLength(4);
  });

  test.each([
    ['http error', res => json(res, { message: 'bad secret-key' }, 401)],
    ['wrapped error', res => json(res, { code: 403, data: null, msg: 'denied' })],
    ['wrapped error without data', res => json(res, { code: 400, msg: 'denied' })],
    ['html', res => res.end('<html></html>')],
    ['redirect', res => res.writeHead(302, { location: '/' }).end()]
  ])('fails on %s and keeps the map', async (name, respond) => {
    addScript('a.js');
    handler = (req, res) => respond(res);
    expect(await upload('--remove')).toBe(1);
    expect(requests).toHaveLength(1);
    expect(fs.existsSync(path.join(dir, 'a.js.map'))).toBe(true);
    expect(output.join('\n')).not.toContain('secret-key');
  });

  test('rejects invalid usage', async () => {
    expect(await cli(['inject', dir])).toBe(1);
    addScript('a.js');
    expect(await cli(['upload', dir, '--endpoint', endpoint, '--release', '1'], {})).toBe(1);
    expect(await cli(['upload', dir, '--endpoint', '/api', '--release', '1', '--inject'])).toBe(1);
    expect(await cli(['upload', dir, '--endpoint', endpoint])).toBe(1);
    expect(await upload('--unknown')).toBe(1);
    expect(await cli(['nope'])).toBe(1);
    expect(await cli(['--help'])).toBe(0);
    expect(read('a.js')).toBe(CODE);
    expect(requests).toHaveLength(0);
  });
});
