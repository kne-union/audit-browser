import { safe } from './singleton';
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

export const normalizeError = (error, options = {}) => {
  const opts = options || {};
  const isObject = !!error && typeof error === 'object';
  const errorType = TYPES.indexOf(opts.errorType) >= 0 ? opts.errorType : 'js';
  const name = (isObject && typeof error.name === 'string' && error.name) || opts.name || (errorType === 'promise' ? 'UnhandledRejection' : 'Error');
  const source = opts.source || null;
  return {
    name: truncate(name, 100),
    rawSource: source,
    payload: {
      errorType,
      message: truncate(describe(error), 1000),
      stack: isObject && typeof error.stack === 'string' ? truncate(error.stack, 4000) : null,
      source: source ? sanitizeUrl(source) || truncate(String(source).split(/[?#]/)[0], 500) : null,
      lineno: toInt(opts.lineno),
      colno: toInt(opts.colno)
    }
  };
};
