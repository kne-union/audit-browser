const { webcrypto } = require('crypto');
const React = require('react');
const { createRoot } = require('react-dom/client');
const sdk = require('../dist/index.js');
const { ErrorBoundary } = require('../dist/react.js');

test('ErrorBoundary reports react errors and renders fallback', async () => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'crypto', { value: webcrypto, configurable: true });
  const events = [];
  window.fetch = (url, init) => {
    if (init.body) events.push(...JSON.parse(init.body).events);
    return Promise.resolve({ status: 200, json: () => Promise.resolve({ enabled: true }) });
  };
  sdk.init({ endpoint: '/api/v1/audit', app: 'demo', autoTrack: false });

  let broken = true;
  const Child = () => {
    if (broken) throw new Error('render failed');
    return 'ok';
  };
  let resetBoundary;
  const onError = jest.fn();
  const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const container = document.createElement('div');
  const root = createRoot(container);
  React.act(() =>
    root.render(
      React.createElement(
        ErrorBoundary,
        {
          onError,
          fallback: ({ error, reset }) => {
            resetBoundary = reset;
            return error.message;
          }
        },
        React.createElement(Child)
      )
    )
  );
  expect(container.textContent).toBe('render failed');
  expect(onError).toHaveBeenCalled();
  await sdk.flush();
  expect(events[0]).toMatchObject({ type: 'error', payload: { errorType: 'react', message: 'render failed' } });
  expect(events[0].payload.componentStack).toBe(onError.mock.calls[0][1].componentStack.trim().slice(0, 2000));
  expect(events[0].payload.componentStack).toContain('Child');
  broken = false;
  React.act(() => resetBoundary());
  expect(container.textContent).toBe('ok');
  React.act(() => root.unmount());
  spy.mockRestore();
  await sdk.shutdown();
});
