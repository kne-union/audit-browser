import { call, getClient, getWindow, safe, setClient } from './singleton';
import { createClient } from './client';
import { hasCrypto, parseUrl } from './utils';

export const init = options =>
  safe(() => {
    const win = getWindow();
    if (!win || getClient() || !options || typeof options.endpoint !== 'string' || !options.endpoint) return;
    const endpoint = parseUrl(options.endpoint);
    if (!endpoint || !/^https?:$/.test(endpoint.protocol) || typeof win.fetch !== 'function' || !hasCrypto()) return;
    setClient(createClient(options, endpoint));
  });

const resolved = () => Promise.resolve();
const ignore = promise => Promise.resolve(promise).catch(() => {});

export const track = call('track');
export const captureError = call('captureError');
export const setContext = call('setContext');
export const identify = call('identify');
export const resetSession = call('resetSession', null);
export const setConsent = call('setConsent');
export const getSessionId = call('getSessionId', null);

const flushClient = call('flush', resolved);
const shutdownClient = call('shutdown', resolved);

export const flush = () => ignore(flushClient());

export const shutdown = () => {
  const done = ignore(shutdownClient());
  safe(() => {
    if (getClient()) setClient(null);
  });
  return done;
};

export default { init, track, captureError, setContext, identify, resetSession, setConsent, flush, shutdown, getSessionId };
