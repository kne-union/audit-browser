const KEY = '__KNE_AUDIT_BROWSER__';

export const getWindow = () => (typeof window !== 'undefined' && window && typeof document !== 'undefined' && document ? window : null);

export const getClient = () => {
  const win = getWindow();
  const holder = win && win[KEY];
  return (holder && holder.client) || null;
};

export const setClient = client => {
  const win = getWindow();
  if (!win) return;
  if (!win[KEY]) win[KEY] = { client: null };
  win[KEY].client = client;
};

export const safe = (fn, fallback) => {
  try {
    return fn();
  } catch (e) {
    return typeof fallback === 'function' ? fallback() : fallback;
  }
};

export const call =
  (method, fallback) =>
  (...args) =>
    safe(() => {
      const client = getClient();
      if (!client || typeof client[method] !== 'function') return typeof fallback === 'function' ? fallback() : fallback;
      return client[method](...args);
    }, fallback);
