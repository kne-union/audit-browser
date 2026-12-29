const { default: audit } = _AuditBrowser;
const { Button, Flex, Table, Typography } = antd;
const { useState, useEffect, useRef } = React;

// 仅用于示例：在初始化瞬间替换 fetch，把上报内容留在页面内，真实接入直接调用 init
const startDemo = onBatch => {
  if (window.__auditDemoActive || audit.getSessionId()) return false;
  window.__auditDemoActive = true;
  const original = window.fetch;
  const reply = data => Promise.resolve({ status: 200, json: () => Promise.resolve({ code: 0, data }) });
  window.fetch = (url, init) => {
    if (url.endsWith('/client-config')) return reply({ enabled: true, sampleRate: 1 });
    const batch = JSON.parse(init.body);
    onBatch(batch);
    return reply({ accepted: batch.events.length, rejected: 0, resetSession: false });
  };
  audit.init({ endpoint: 'https://audit.example.invalid/api/v1/audit', app: 'order-center-demo', env: 'demo', release: '1.4.0', autoTrack: { api: false, trace: false, presence: false, error: false, resource: false } });
  window.fetch = original;
  return true;
};

const stopDemo = () => {
  audit.setConsent(false);
  audit.shutdown();
  window.__auditDemoActive = false;
};

const EventLog = ({ rows }) => (
  <Table
    rowKey="eventId"
    size="small"
    pagination={false}
    dataSource={rows}
    columns={[
      { title: '类型', dataIndex: 'type', width: 110 },
      { title: '事件', dataIndex: 'name' },
      { title: '属性', dataIndex: 'payload', render: value => <code>{JSON.stringify(value)}</code> },
      { title: '会话', dataIndex: 'sessionId', render: value => value.slice(0, 8) },
      { title: '上下文', dataIndex: 'context' }
    ]}
  />
);

const BaseExample = () => {
  const [rows, setRows] = useState([]);
  const [started, setStarted] = useState(false);
  const [busy, setBusy] = useState(false);
  const owned = useRef(false);

  useEffect(
    () => () => {
      if (owned.current) stopDemo();
    },
    []
  );

  const onBatch = batch =>
    setRows(prev =>
      batch.events
        .map(event => Object.assign({}, event, { sessionId: batch.sessionId, context: [batch.context.label, batch.context.bizId].filter(Boolean).join(' / ') || '-' }))
        .reverse()
        .concat(prev)
        .slice(0, 12)
    );

  const begin = () => {
    owned.current = startDemo(onBatch);
    setBusy(!owned.current);
    setStarted(owned.current);
  };

  const stop = () => {
    stopDemo();
    owned.current = false;
    setStarted(false);
  };

  return (
    <Flex vertical gap={12}>
      <Typography.Text type="secondary">示例在本地模拟上报接口，不会发送真实请求。</Typography.Text>
      {busy && <Typography.Text type="warning">当前页面已有运行中的实例，请先停止另一个示例。</Typography.Text>}
      <Flex wrap gap={8}>
        {started ? (
          <Button onClick={stop}>停止采集</Button>
        ) : (
          <Button type="primary" onClick={begin}>
            init 开始采集
          </Button>
        )}
        <Button
          disabled={!started}
          onClick={() => {
            audit.identify('王晓明');
            audit.setContext({ bizId: 'SO20261229001', channel: 'web' });
            audit.track('order_submit', { sku: 'SKU-10086', quantity: 2, paid: false });
            audit.flush();
          }}
        >
          设置上下文并埋点
        </Button>
        <Button disabled={!started} data-audit="export_orders" onClick={() => audit.flush()}>
          自动点击采集（data-audit）
        </Button>
        <Button
          disabled={!started}
          onClick={() => {
            audit.captureError(new TypeError('无法读取订单明细'));
            audit.flush();
          }}
        >
          captureError
        </Button>
        <Button
          disabled={!started}
          onClick={() => {
            audit.resetSession();
            audit.track('logout');
            audit.flush();
          }}
        >
          resetSession
        </Button>
      </Flex>
      <EventLog rows={rows} />
    </Flex>
  );
};

render(<BaseExample />);
