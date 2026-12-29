const { init, flush, shutdown, setConsent, getSessionId } = _AuditBrowser;
const { ErrorBoundary } = _AuditBrowserReact;
const { Button, Flex, Result, Switch, Typography } = antd;
const { useState, useEffect, useRef } = React;

// 仅用于示例：在初始化瞬间替换 fetch，把上报内容留在页面内
const initDemo = onEvent => {
  if (window.__auditDemoActive || getSessionId()) return false;
  window.__auditDemoActive = true;
  const original = window.fetch;
  const reply = data => Promise.resolve({ status: 200, json: () => Promise.resolve(data) });
  window.fetch = (url, initOptions) => {
    if (url.endsWith('/client-config')) return reply({ enabled: true, sampleRate: 1 });
    JSON.parse(initOptions.body).events.forEach(onEvent);
    return reply({ accepted: 1, rejected: 0, resetSession: false });
  };
  init({ endpoint: 'https://audit.example.invalid/api/v1/audit', app: 'boundary-demo', env: 'demo', autoTrack: false, consent: false });
  window.fetch = original;
  return true;
};

const stopDemo = () => {
  setConsent(false);
  shutdown();
  window.__auditDemoActive = false;
};

const InventoryPanel = ({ broken }) => {
  if (broken) throw new RangeError('库存数量不能为负数');
  return <Typography.Text>库存面板运行正常：SKU-10086 剩余 36 件</Typography.Text>;
};

const BoundaryExample = () => {
  const [ready, setReady] = useState(false);
  const [consent, setAllowed] = useState(false);
  const [broken, setBroken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState(null);
  const owned = useRef(false);

  const stop = () => {
    stopDemo();
    owned.current = false;
    setReady(false);
    setAllowed(false);
    setBroken(false);
  };

  useEffect(
    () => () => {
      if (owned.current) stopDemo();
    },
    []
  );

  const begin = () => {
    owned.current = initDemo(setLast);
    setBusy(!owned.current);
    setReady(owned.current);
    setLast(null);
  };

  return (
    <Flex vertical gap={12}>
      <Typography.Text type="secondary">以 consent: false 初始化。未同意时错误边界照常兜底，但不会上报。示例不会发送真实请求。</Typography.Text>
      {busy && <Typography.Text type="warning">当前页面已有运行中的实例，请先停止另一个示例。</Typography.Text>}
      {ready ? (
        <>
          <Flex gap={12} align="center" wrap>
            <Switch
              checked={consent}
              onChange={value => {
                setConsent(value);
                setAllowed(value);
              }}
            />
            <span>同意采集</span>
            <Button danger onClick={() => setBroken(true)}>
              触发渲染错误
            </Button>
            <Button onClick={stop}>结束示例</Button>
          </Flex>
          <div className="audit-demo-panel">
            <ErrorBoundary
              onError={() => flush()}
              fallback={({ error, reset }) => (
                <Result
                  status="warning"
                  title="库存面板加载失败"
                  subTitle={error.message}
                  extra={
                    <Button
                      type="primary"
                      onClick={() => {
                        setBroken(false);
                        reset();
                      }}
                    >
                      重试
                    </Button>
                  }
                />
              )}
            >
              <InventoryPanel broken={broken} />
            </ErrorBoundary>
          </div>
          <Typography.Text>{last ? `已上报 [${last.payload.errorType}] ${last.name}: ${last.payload.message}` : '尚未上报任何错误'}</Typography.Text>
        </>
      ) : (
        <div>
          <Button type="primary" onClick={begin}>
            初始化（未同意）
          </Button>
        </div>
      )}
    </Flex>
  );
};

render(<BoundaryExample />);
