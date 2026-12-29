import { getWindow, safe } from './singleton';
import { sanitizeUrl, truncate } from './utils';

const TYPES = ['js', 'promise', 'react', 'resource', 'api'];
const EXTENSION = /(chrome|moz|safari|safari-web|ms-browser|opera)-extension:\/\/|webkit-masked-url:\/\//i;

const describe = value =>
  safe(() => {
    if (typeof value === 'string') return value;
    if (value === undefined || value === null) return String(value);
    if (typeof value.message === 'string') return value.message;
    if (typeof value.msg === 'string') return value.msg;
    return JSON.stringify(value) || String(value);
  }, 'Unknown error');

const toInt = value => (typeof value === 'number' && isFinite(value) ? Math.round(value) : null);

// 依据出错位置（首个含地址的栈帧）判断是否来自浏览器扩展
const firstFrame = stack => (stack ? stack.split('\n').find(line => /[a-z-]+:\/\//i.test(line)) || '' : '');

export const isNoise = (source, stack) => EXTENSION.test(source || '') || EXTENSION.test(firstFrame(stack));

const V8_FRAME = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const GECKO_FRAME = /^\s*(.*?)@((?:[a-z-]+:)?[^\s]*?):(\d+):(\d+)\s*$/i;
const MAX_DEBUG_IDS = 10;
const MAX_DEBUG_URL = 500;
const MAX_DEBUG_SIZE = 2000;

// 只取堆栈中出现且已注册的脚本，键与栈帧里的地址保持一致
const collectDebugIds = stack =>
  safe(() => {
    const win = stack && getWindow();
    const registry = win && win._kneDebugIds;
    if (!registry || typeof registry !== 'object') return null;
    const result = {};
    let count = 0;
    let size = 0;
    stack.split('\n').some(line => {
      const text = line.slice(0, 1000);
      const match = V8_FRAME.exec(text) || GECKO_FRAME.exec(text);
      if (!match) return false;
      const file = match[2].replace(/^address at /, '');
      if (file.length > MAX_DEBUG_URL || /^eval at /.test(file) || file.indexOf(' (') >= 0 || file === '__proto__') return false;
      if (Object.prototype.hasOwnProperty.call(result, file) || !Object.prototype.hasOwnProperty.call(registry, file)) return false;
      const id = registry[file];
      if (typeof id !== 'string' || !/^[0-9a-f-]{8,64}$/.test(id)) return false;
      size += file.length + id.length;
      if (size > MAX_DEBUG_SIZE) return true;
      result[file] = id;
      count++;
      return count >= MAX_DEBUG_IDS;
    });
    return count ? result : null;
  }, null);

// 不同版本的 SDK 入口可能共用实例，扩展字段统一在持有实例的一侧校验
const optionalText = (opts, key, max) =>
  safe(() => {
    const value = typeof opts[key] === 'string' ? opts[key].trim() : '';
    return value ? truncate(value, max) : null;
  }, null);

export const normalizeError = (error, options = {}) => {
  const opts = options || {};
  const isObject = !!error && typeof error === 'object';
  const errorType = TYPES.indexOf(opts.errorType) >= 0 ? opts.errorType : 'js';
  const name = (isObject && typeof error.name === 'string' && error.name) || opts.name || (errorType === 'promise' ? 'UnhandledRejection' : 'Error');
  const source = opts.source || null;
  const payload = {
    errorType,
    message: truncate(describe(error), 1000),
    stack: isObject && typeof error.stack === 'string' ? truncate(error.stack, 4000) : null,
    source: source ? sanitizeUrl(source) || truncate(String(source).split(/[?#]/)[0], 500) : null,
    lineno: toInt(opts.lineno),
    colno: toInt(opts.colno)
  };
  // 以下字段仅在有值时附带，旧版服务端会忽略
  const debugIds = collectDebugIds(payload.stack);
  const fingerprint = optionalText(opts, 'fingerprint', 200);
  const componentStack = optionalText(opts, 'componentStack', 2000);
  if (debugIds) payload.debugIds = debugIds;
  if (fingerprint) payload.fingerprint = fingerprint;
  if (componentStack) payload.componentStack = componentStack;
  return {
    name: truncate(name, 100),
    rawSource: source,
    payload
  };
};
