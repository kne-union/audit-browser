import { safe } from './singleton';
import { byteLength } from './utils';

export const MAX_EVENTS = 50;
const MAX_BODY = 59 * 1024;
const MAX_QUEUE = 200;
const MAX_RETRIES = 3;
const RETRY_DELAY = 2000;
const KEEPALIVE_QUOTA = 64 * 1024;

// 兼容宿主包成 { code, data } 的响应
export const unwrap = body => {
  if (!body || typeof body !== 'object') return null;
  if (body.code !== undefined && 'data' in body) return body.data && typeof body.data === 'object' ? body.data : null;
  return body;
};

// 同步发起请求，保证页面卸载前能送出
export const request = (nativeFetch, url, options, timeout = 15000) => {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const init = Object.assign({ credentials: 'omit' }, options);
  if (controller) init.signal = controller.signal;
  let pending;
  try {
    pending = Promise.resolve(nativeFetch(url, init));
  } catch (e) {
    pending = Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (controller) safe(() => controller.abort());
      reject(new Error('timeout'));
    }, timeout);
    pending
      .then(response => {
        const status = response.status;
        if (status < 200 || status >= 300) return { status, data: null };
        return Promise.resolve()
          .then(() => response.json())
          .then(
            body => ({ status, data: unwrap(body) }),
            () => ({ status, data: null })
          );
      })
      .then(
        result => {
          clearTimeout(timer);
          resolve(result);
        },
        err => {
          clearTimeout(timer);
          reject(err);
        }
      );
  });
};

const isOffline = () => safe(() => window.navigator.onLine === false, false);

export const createTransport = host => {
  const inflight = new Set();
  let queue = [];
  let retryTimer = null;
  let keepaliveBytes = 0;
  let generation = 0;
  let stopped = false;
  let persisted = false;

  const trim = () => {
    if (queue.length > MAX_QUEUE) queue = queue.slice(queue.length - MAX_QUEUE);
  };

  const unpersist = () => {
    if (persisted) host.storage.remove('queue');
    persisted = false;
  };

  const persist = () =>
    safe(() => {
      const items = queue.filter(item => item.event.type !== 'presence').map(item => Object.assign({}, item, { context: host.envelope(item, []).context }));
      if (!items.length) return unpersist();
      host.storage.set('queue', items);
      persisted = true;
    });

  const clearRetry = () => {
    clearTimeout(retryTimer);
    retryTimer = null;
  };

  const send = batch => {
    const first = batch[0];
    const body = JSON.stringify(
      host.envelope(
        first,
        batch.map(item => item.event)
      )
    );
    const size = byteLength(body);
    // 浏览器限制在途 keepalive 请求总量为 64KB，超出时退回普通请求
    const keepalive = keepaliveBytes + size <= KEEPALIVE_QUOTA;
    if (keepalive) keepaliveBytes += size;
    const current = generation;
    const task = request(host.fetch, host.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body, keepalive })
      .then(
        ({ status, data }) => {
          if (current !== generation) return false;
          if (status === 429 || status >= 500 || status === 0) return retry(batch);
          if (data) safe(() => host.onResponse(data, first.sessionId));
          return false;
        },
        () => (current === generation ? retry(batch) : false)
      )
      .then(failed => {
        if (keepalive) keepaliveBytes -= size;
        inflight.delete(task);
        return failed;
      });
    inflight.add(task);
    return task;
  };

  const retry = batch => {
    const retries = (batch[0].retries || 0) + 1;
    if (retries > MAX_RETRIES) return true;
    const items = batch.filter(item => item.event.type !== 'presence').map(item => Object.assign({}, item, { retries }));
    queue = items.concat(queue);
    trim();
    persist();
    if (stopped) return true;
    if (!retryTimer) {
      retryTimer = setTimeout(
        () => {
          retryTimer = null;
          flush();
        },
        RETRY_DELAY * Math.pow(2, retries - 1)
      );
    }
    return true;
  };

  const takeBatch = limit => {
    queue = queue.filter(item => host.accept(item));
    if (!queue.length) return [];
    const first = queue[0];
    let size = byteLength(JSON.stringify(host.envelope(first, [])));
    let count = 0;
    while (count < queue.length && count < limit) {
      const item = queue[count];
      if (item.sessionId !== first.sessionId) break;
      const itemSize = byteLength(JSON.stringify(item.event)) + 1;
      if (size + itemSize > MAX_BODY) {
        if (count > 0) break;
        queue.shift();
        return takeBatch(limit);
      }
      size += itemSize;
      count++;
    }
    return queue.splice(0, count);
  };

  // immediate：页面隐藏或关闭时并行送出全部批次
  const flush = immediate => {
    if (stopped || !host.ready(immediate)) return Promise.resolve();
    if (!queue.length) return Promise.all(Array.from(inflight)).then(() => {});
    if (isOffline()) {
      queue = queue.filter(item => item.event.type !== 'presence');
      persist();
      return Promise.resolve();
    }
    clearRetry();
    unpersist();
    const current = generation;
    if (immediate) {
      while (queue.length) {
        const batch = takeBatch(MAX_EVENTS);
        if (batch.length) send(batch);
        else break;
      }
      return Promise.all(Array.from(inflight)).then(() => {});
    }
    const next = () => {
      if (current !== generation || stopped) return Promise.resolve();
      const batch = takeBatch(host.batchSize());
      if (!batch.length) return Promise.resolve();
      return send(batch).then(failed => (failed ? undefined : next()));
    };
    return Promise.all(Array.from(inflight)).then(results => (results.some(Boolean) ? undefined : next()));
  };

  return {
    add: item => {
      if (item.event.type === 'presence' && queue.some(queued => queued.event.type === 'presence')) return;
      queue.push(item);
      trim();
      if (queue.length >= host.batchSize() && !inflight.size && !retryTimer) flush();
    },
    tick: () => {
      if (!retryTimer && !inflight.size) flush();
    },
    flush,
    restore: () => {
      const items = host.storage.get('queue');
      host.storage.remove('queue');
      if (Array.isArray(items)) queue = items.filter(item => item && item.event && item.sessionId && item.event.type && Date.now() - item.event.occurredAt < 24 * 3600 * 1000).concat(queue);
      trim();
    },
    clear: () => {
      generation++;
      queue = [];
      clearRetry();
      host.storage.remove('queue');
      persisted = false;
    },
    stop: () => {
      const done = flush(true);
      clearRetry();
      if (queue.length) persist();
      stopped = true;
      return done;
    }
  };
};
