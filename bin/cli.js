#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const USAGE = `用法：
  kne-audit-sourcemap inject <dir>
  kne-audit-sourcemap upload <dir> --endpoint <接口前缀> --release <版本> [--app <应用>] [--url-prefix <前缀>] [--inject] [--remove]

选项：
  --endpoint    审计接口前缀，如 https://example.com/api/v1/audit
  --release     版本号，与 SDK 初始化时的 release 一致
  --app         应用标识，中心模式必填
  --url-prefix  加在相对路径前的路径前缀
  --key         上传密钥，建议改用环境变量 AUDIT_SOURCEMAP_KEY
  --inject      上传前注入 debug id
  --remove      删除已上传成功的 .map 文件`;

const MAP_FILE = /\.(?:js|mjs|cjs)\.map$/i;
const DEBUG_ID = /^[0-9a-f-]{8,64}$/;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const CONCURRENCY = 4;
const MAX_RETRIES = 3;
const RETRY_DELAY = 1000;
const TIMEOUT = 120000;
const FLAGS = ['inject', 'remove'];
const VALUES = ['endpoint', 'release', 'app', 'url-prefix', 'key'];

const fail = (message, retry) => Object.assign(new Error(message), { retry: !!retry });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const retryable = code => Number(code) === 429 || (Number(code) >= 500 && Number(code) < 600);

// ---------- 参数 ----------

const parseArgs = argv => {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') return { help: true, code: command ? 0 : 1 };
  if (command !== 'inject' && command !== 'upload') throw fail(`未知命令：${command}`);
  const args = { command };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '-h' || arg === '--help') return { help: true, code: 0 };
    if (arg.indexOf('--') !== 0) {
      if (args.dir) throw fail(`多余的参数：${arg}`);
      args.dir = arg;
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    if (command === 'upload' && FLAGS.indexOf(name) >= 0 && eq < 0) args[name] = true;
    else if (command === 'upload' && VALUES.indexOf(name) >= 0) {
      const value = eq < 0 ? rest[++i] : arg.slice(eq + 1);
      if (!value || (eq < 0 && value.indexOf('--') === 0)) throw fail(`--${name} 缺少取值`);
      args[name] = value;
    } else throw fail(`未知选项：${eq < 0 ? arg : arg.slice(0, eq)}`);
  }
  if (!args.dir) throw fail('缺少 <dir> 参数');
  return args;
};

// ---------- 文件 ----------

const findMaps = (root, dir = root, out = []) => {
  fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .forEach(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) findMaps(root, full, out);
      else if (entry.isFile() && MAP_FILE.test(entry.name)) out.push(path.relative(root, full).split(path.sep).join('/'));
    });
  return out;
};

const readMap = file => {
  const raw = fs.readFileSync(file);
  let map;
  try {
    map = JSON.parse(raw.toString('utf8'));
  } catch (e) {
    map = null;
  }
  if (!map || typeof map !== 'object' || (typeof map.mappings !== 'string' && !Array.isArray(map.sections))) throw fail('不是有效的 Source Map 文件');
  return { raw, map };
};

// 原地覆盖，保留原有的文件权限
const writeFile = (file, data) => fs.writeFileSync(file, data);

// ---------- VLQ ----------

const decodeVlq = text => {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < text.length && shift <= 35; i++) {
    const digit = BASE64.indexOf(text[i]);
    if (digit < 0) break;
    value += (digit & 31) * Math.pow(2, shift);
    if (!(digit & 32)) {
      const result = Math.floor(value / 2);
      return { value: value % 2 ? -result : result, length: i + 1 };
    }
    shift += 5;
  }
  throw fail('Source Map 的 mappings 无法解析');
};

const encodeVlq = number => {
  let value = number < 0 ? -number * 2 + 1 : number * 2;
  let out = '';
  do {
    const digit = value % 32;
    value = Math.floor(value / 32);
    out += BASE64[value > 0 ? digit | 32 : digit];
  } while (value > 0);
  return out;
};

// 同一行后续分段的列号是相对值，只改首行第一个分段的第一个字段
const shiftMappings = (mappings, offset) => {
  if (!mappings || mappings[0] === ';') return mappings;
  const first = decodeVlq(mappings);
  return encodeVlq(first.value + offset) + mappings.slice(first.length);
};

// ---------- 注入 ----------

// 注入到构建产物的代码必须自包含、单行、纯 ASCII，且任何异常都不能影响宿主脚本
const buildSnippet = (id, isModule) =>
  `;(function(i){try{var g=typeof self!='undefined'?self:typeof globalThis!='undefined'?globalThis:this,` +
  `d=${isModule ? 'null' : "typeof document!='undefined'&&document.currentScript"},u=d&&typeof d.src=='string'?d.src:'';` +
  `if(!u){var s=String(new Error().stack||'').split('\\n');for(var n=0;n<s.length;n++){` +
  `if(/:\\d+:\\d+\\)?$/.test(s[n])){var m=/(?:^|[\\s(@])((?:[a-z][\\w+.-]*:\\/\\/|\\/)[^\\s()]*?):\\d+:\\d+\\)?$/i.exec(s[n]);` +
  `if(m&&s[n].indexOf('eval at ')<0&&s[n].indexOf('>')<0)u=m[1];break}}}` +
  `if(g&&u)(g._kneDebugIds=g._kneDebugIds||{})[u]=i}catch(e){}})('${id}');`;

const SNIPPET = /;\(function\(i\)\{try\{var g=[^\n]*?if\(g&&u\)\(g\._kneDebugIds=g\._kneDebugIds\|\|\{\}\)\[u\]=i\}catch\(e\)\{\}\}\)\('([0-9a-f-]{8,64})'\);/;

// 找出开头的指令序言，插在它前面会让 'use strict' 失效
const readPrologue = code => {
  const skip = pos => {
    for (;;) {
      while (pos < code.length && /\s/.test(code[pos])) pos++;
      if (code.startsWith('//', pos)) {
        while (pos < code.length && !/[\r\n]/.test(code[pos])) pos++;
      } else if (code.startsWith('/*', pos)) {
        const end = code.indexOf('*/', pos + 2);
        if (end < 0) return code.length;
        pos = end + 2;
      } else return pos;
    }
  };
  const result = { strict: false, end: 0 };
  let pos = skip(0);
  while (code[pos] === '"' || code[pos] === "'") {
    const close = code.indexOf(code[pos], pos + 1);
    const body = close < 0 ? '\\' : code.slice(pos + 1, close);
    if (/[\\\r\n]/.test(body)) break;
    const next = skip(close + 1);
    let end;
    if (code[next] === ';') end = next + 1;
    else if (next >= code.length) end = close + 1;
    // 换行自动插入分号，排除续行的表达式
    else if (/[\r\n]/.test(code.slice(close + 1, next)) && !/[([`.+\-*/%,=?<>&|^]/.test(code[next]) && !/^in(?:stanceof)?\b/.test(code.slice(next, next + 11))) end = close + 1;
    else break;
    if (body === 'use strict') result.strict = true;
    result.end = end;
    pos = next;
  }
  return result;
};

// 由内容生成，重复构建结果稳定，不会让缓存白白失效
const generateId = (code, mappings) => {
  const hex = crypto.createHash('sha256').update(code).update('\0').update(mappings).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const withComment = (code, id) => {
  const tail = code.slice(-4096);
  const comment = `//# debugId=${id}`;
  if (new RegExp(`(?:^|\\n)${comment}\\s*(?:\\n|$)`).test(tail)) return code;
  // sourceMappingURL 保持在最后一行，兼容只认末行的工具
  const url = /(^|\n)\/\/[#@] sourceMappingURL=[^\n]*\s*$/.exec(tail);
  const head = url ? code.slice(0, code.length - tail.length + url.index + url[1].length) : code;
  const gap = head && !head.endsWith('\n') ? '\n' : '';
  return `${head}${gap}${comment}\n${code.slice(head.length)}`;
};

const mapId = map => {
  const id = String(map.debug_id || map.debugId || '').toLowerCase();
  return DEBUG_ID.test(id) ? id : null;
};

// 返回 { status: 'injected' | 'exists' | 'skipped', id, reason }
const injectOne = mapFile => {
  const { map } = readMap(mapFile);
  if (Array.isArray(map.sections)) return { status: 'skipped', reason: '不支持向含 sections 的索引型 Source Map 注入' };
  const scriptFile = mapFile.slice(0, -4);
  let stat = null;
  try {
    stat = fs.lstatSync(scriptFile);
  } catch (e) {}
  if (!stat || !stat.isFile()) return { status: 'skipped', reason: '找不到对应的脚本文件' };

  // 按 latin1 处理以原样保留脚本字节；插入内容全是 ASCII，字符数等于列数
  const code = fs.readFileSync(scriptFile, 'latin1');
  const existing = SNIPPET.exec(code);
  const known = mapId(map);
  if (existing) {
    const id = existing[1];
    if (known !== id) throw fail('脚本已注入 debug id，但 Source Map 中的 debug_id 不一致，请重新构建');
    const next = withComment(code, id);
    if (next !== code) writeFile(scriptFile, Buffer.from(next, 'latin1'));
    return { status: 'exists', id };
  }

  const bom = code.startsWith('\xef\xbb\xbf') ? 3 : 0;
  if (code.startsWith('#!', bom)) return { status: 'skipped', reason: '不支持以 #! 开头的脚本' };
  const id = known || generateId(code, map.mappings);
  let snippet = buildSnippet(id, /\.mjs$/i.test(scriptFile));
  let at = bom;
  const prologue = readPrologue(bom ? code.slice(bom) : code);
  if (prologue.end && !/[\r\n]/.test(code.slice(bom, bom + prologue.end))) at = bom + prologue.end;
  else if (prologue.strict) snippet = `'use strict'${snippet}`;

  map.mappings = shiftMappings(map.mappings, snippet.length);
  map.debug_id = id;
  const next = withComment(code.slice(0, at) + snippet + code.slice(at), id);

  // 两个文件要么都更新，要么都保持原样
  const original = fs.readFileSync(mapFile);
  writeFile(mapFile, JSON.stringify(map));
  try {
    writeFile(scriptFile, Buffer.from(next, 'latin1'));
  } catch (e) {
    writeFile(mapFile, original);
    throw e;
  }
  return { status: 'injected', id };
};

const injectAll = (root, files, log) => {
  let failed = 0;
  files.forEach(file => {
    try {
      const result = injectOne(path.join(root, file));
      const script = file.slice(0, -4);
      if (result.status === 'skipped') log.warn(`跳过注入 ${script}：${result.reason}`);
      else log.info(`${result.status === 'exists' ? '已注入过' : '已注入'} ${script} (${result.id})`);
    } catch (e) {
      failed++;
      log.error(`注入失败 ${file}：${e.message}`);
    }
  });
  if (failed) throw fail(`${failed} 个文件注入失败`);
};

// ---------- 上传 ----------

const pushUrl = endpoint => {
  let url;
  try {
    url = new URL(endpoint);
  } catch (e) {
    url = null;
  }
  if (!url || !/^https?:$/.test(url.protocol)) throw fail('--endpoint 需为完整的 http(s) 地址，如 https://example.com/api/v1/audit');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/sourcemap/push`;
  url.search = '';
  url.hash = '';
  return url;
};

const joinFile = (prefix, relative) => {
  const file = relative.slice(0, -4);
  const head = (prefix || '').trim();
  if (!head) return file;
  return `${head.replace(/\/+$/, '')}/${file}`;
};

const post = (url, key, body) =>
  new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Length': data.length, Accept: 'application/json' } }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size <= 1024 * 1024) chunks.push(chunk);
      });
      res.on('error', err => reject(fail(`网络错误：${err.message}`, true)));
      res.on('aborted', () => reject(fail('网络错误：响应中断', true)));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    const timer = setTimeout(() => req.destroy(new Error('请求超时')), TIMEOUT);
    req.on('close', () => clearTimeout(timer));
    req.on('error', err => reject(fail(`网络错误：${err.message}`, true)));
    req.end(data);
  });

const retryAfter = header => {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return isFinite(ms) ? Math.min(60000, Math.max(0, ms)) : undefined;
};

// 兼容直接返回对象和 { code, data, msg } 包装两种响应
const checkResponse = ({ status, headers, text }) => {
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (e) {}
  const valid = !!body && typeof body === 'object' && !Array.isArray(body);
  const detail = valid ? String(body.msg || body.message || body.error || '').slice(0, 300) : '';
  const delay = retryAfter(headers['retry-after']);
  if (status < 200 || status >= 300) throw Object.assign(fail(`HTTP ${status}${detail ? ` ${detail}` : ''}`, retryable(status)), { delay });
  // 网关或前端兜底返回的 HTML 不能算成功，否则 --remove 会误删
  if (!valid) throw fail('响应不是 JSON 对象，请检查 --endpoint');
  if (body.code === undefined || body.code === null) return body;
  if ([0, 200, '0', '200'].indexOf(body.code) < 0) throw Object.assign(fail(`code ${body.code}${detail ? ` ${detail}` : ''}`, retryable(body.code)), { delay });
  return body.data;
};

const push = async (options, body) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return checkResponse(await post(options.url, options.key, body));
    } catch (e) {
      if (!e.retry || attempt >= MAX_RETRIES) throw e;
      await sleep(e.delay !== undefined ? e.delay : options.retryDelay * Math.pow(2, attempt));
    }
  }
};

const uploadAll = async (root, files, args, options, log) => {
  const queue = files.slice();
  let failed = 0;
  const worker = async () => {
    while (queue.length) {
      const relative = queue.shift();
      const file = path.join(root, relative);
      try {
        const { raw, map } = readMap(file);
        const body = { release: args.release, file: joinFile(args['url-prefix'], relative), contentGzip: zlib.gzipSync(raw).toString('base64') };
        if (args.app) body.app = args.app;
        const debugId = mapId(map);
        if (debugId) body.debugId = debugId;
        await push(options, body);
        if (args.remove) fs.unlinkSync(file);
        log.info(`已上传 ${body.file}${args.remove ? '（本地 .map 已删除）' : ''}`);
      } catch (e) {
        failed++;
        log.error(`上传失败 ${relative}：${e.message.split(options.key).join('***')}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
  log.info(`完成：成功 ${files.length - failed}，失败 ${failed}`);
  if (failed) throw fail(`${failed} 个文件上传失败`);
};

const run = async (argv, { env = process.env, log = { info: console.log, warn: console.warn, error: console.error }, retryDelay = RETRY_DELAY } = {}) => {
  try {
    let args;
    try {
      args = parseArgs(argv);
    } catch (e) {
      log.error(`${e.message}\n\n${USAGE}`);
      return 1;
    }
    if (args.help) {
      log.info(USAGE);
      return args.code;
    }
    let options;
    if (args.command === 'upload') {
      if (!args.endpoint) throw fail('缺少 --endpoint');
      if (!args.release) throw fail('缺少 --release');
      const key = (args.key || env.AUDIT_SOURCEMAP_KEY || '').trim();
      if (!key) throw fail('缺少上传密钥，请设置环境变量 AUDIT_SOURCEMAP_KEY');
      if (!/^[\x21-\x7e]+$/.test(key)) throw fail('上传密钥含有非法字符');
      options = { url: pushUrl(args.endpoint), key, retryDelay };
    }
    const root = path.resolve(args.dir);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw fail(`目录不存在：${args.dir}`);
    const files = findMaps(root);
    if (!files.length) throw fail(`${args.dir} 下没有找到 *.js.map 文件，请确认构建已生成 Source Map`);
    if (args.command === 'inject' || args.inject) injectAll(root, files, log);
    if (args.command === 'upload') await uploadAll(root, files, args, options, log);
    return 0;
  } catch (e) {
    log.error(e.message);
    return 1;
  }
};

if (require.main === module) run(process.argv.slice(2)).then(code => (process.exitCode = code));

module.exports = { run, shiftMappings };
