<!--START_SECTION:DOC_MD-->

# audit-browser

### 描述

用于审计与可观测的无框架浏览器 SDK，提供页面浏览、埋点、错误采集与前后端链路关联，支持远程配置、采样和用户同意开关

### 关键词

audit, observability, analytics, tracking, pageview, error-tracking, tracing, monitoring, browser-sdk, session, error-boundary, react, javascript

### 安装

```shell
npm i --save @kne/audit-browser
```

### 概述

`@kne/audit-browser` 是配合 `@kne/fastify-audit` 使用的浏览器采集 SDK，负责收集页面浏览、用户行为、前端错误和浏览器侧的接口情况，并通过链路请求头把前端会话与后端日志关联起来。主入口不依赖任何框架，React 错误边界从单独入口引入。

#### 快速接入

```js
import audit from '@kne/audit-browser';

// 尽量在应用入口最早处调用
audit.init({
  endpoint: '/api/v1/audit',
  app: 'order-center',
  env: 'production',
  release: '1.4.0',
  tracePropagationTargets: ['https://api.example.com']
});

audit.identify('张三');
audit.track('order_submit', { sku: 'A100', quantity: 2 });

// 退出登录时
audit.resetSession();
```

接入独立部署的审计中心时，把 `endpoint` 指向中心地址并传入分配的 `clientKey`。业务后端如果跨域，需要加入 `tracePropagationTargets` 才能关联会话：

```js
audit.init({
  endpoint: 'https://audit.example.com/api/v1/audit',
  clientKey: 'pub_xxx',
  release: '1.4.0',
  tracePropagationTargets: ['https://api.example.com']
});
```

#### 通过 script 标签接入

需要在页面最早阶段开始采集，或项目没有构建工具时，可以直接引入 `dist/audit.global.js`。脚本加载后通过全局对象 `KneAudit` 调用全部方法。

```html
<head>
  <script src="/vendor/audit.global.js"></script>
  <script>
    // 脚本加载失败时跳过，不影响业务
    window.KneAudit &&
      KneAudit.init({
        endpoint: '/api/v1/audit',
        app: 'order-center',
        env: 'production',
        release: '1.4.0'
      });
  </script>

  <script src="/app.js" defer></script>
</head>
```

- 把这两段脚本放在 `<head>` 靠前的位置，排在其他脚本之前，并且不要加 `async`、`defer`。此后发生的脚本错误、资源加载失败和接口请求都会被采集。
- 该文件可以复制到自己的静态目录，也可以通过 CDN 引用：`https://cdn.jsdelivr.net/npm/@kne/audit-browser@<版本号>/dist/audit.global.js`。
- 跨域脚本需要加 `crossorigin="anonymous"` 且服务器允许跨域，才能拿到完整的错误信息。页面有 CSP 时，需放行脚本地址和审计接口地址。
- 业务代码里继续从 `@kne/audit-browser` 引入 `track`、`identify` 等方法即可，它们和 `KneAudit` 共用同一个实例。业务代码中再次调用 `init` 会被忽略，`resolveRoute` 这类配置要写在页面里的 `init` 中。

#### 上传 Source Map

把构建产出的 Source Map 上传到审计服务后，服务端可以把压缩后的错误堆栈还原到源码位置。

```bash
# 构建完成后执行，密钥放在 CI 的环境变量 AUDIT_SOURCEMAP_KEY 中
npx -p @kne/audit-browser kne-audit-sourcemap upload ./build --endpoint https://example.com/api/v1/audit \
  --release 1.4.0 --app order-center --inject --remove
```

- `--release` 应与 SDK 初始化时的 `release` 一致。
- 建议生成隐藏的 Source Map，例如 webpack 配置 `devtool: 'hidden-source-map'`、Vite 配置 `build.sourcemap: 'hidden'`，这样脚本里不会带上 `.map` 文件的引用。上传时加 `--remove` 删除本地 `.map` 文件，避免源码随构建产物公开。
- Create React App 等项目设置 `GENERATE_SOURCEMAP=false` 后不会生成任何 Source Map，也就无法上传和还原堆栈。
- `--inject` 会给每个脚本和对应的 Source Map 写入同一个 debug id。SDK 上报错误时带上堆栈中脚本的 debug id，服务端据此精确匹配，适合文件名不含 hash 或版本号不可靠的场景。注入会改动脚本内容，需在计算 SRI 摘要或部署之前执行。

#### 主要特性

- **页面与流量**：自动记录首次加载和单页应用路由切换（History 与 `#/` Hash 路由）的浏览，同一页面不重复计数；停留时长只累计页面可见时间。同时采集来源、UTM 参数和在线心跳。
- **行为与错误**：自动记录带 `data-audit` 属性元素的点击、JS 错误、未处理的 Promise 异常和资源加载失败，并过滤浏览器扩展产生的噪声。点击只上报属性值。
- **前端性能**：采集 TTFB、首次绘制、首屏、LCP、DOM Ready、页面加载，以及脚本、样式、图片等资源耗时。资源部署在 CDN 上时同样由浏览器上报。
- **错误定位与归类**：附带零依赖的命令行工具 `kne-audit-sourcemap`，用于注入 debug id 和上传 Source Map；手动上报时可指定 `fingerprint` 自定义归类，React 错误边界会上报组件栈。
- **前后端关联**：为同源和白名单内的 `fetch`、`XMLHttpRequest` 请求注入 `x-audit-trace-id`、`x-audit-session-id`，设置了 `bizId` 时附带 `x-audit-biz-id`。仅第三方请求和网络失败在前端上报接口摘要。
- **会话管理**：访客 ID 与首访时间持久保存；128 位随机会话 ID 在标签页间共享，30 分钟无活动后轮换，服务端发现身份冲突时也会通知轮换。
- **独立上报**：使用独立的 `fetch` 批量发送，不携带登录凭证，不经过业务请求封装。离线时有限缓存，限流或服务异常时有限重试，页面隐藏时立即发送。
- **远程控制**：启动时及运行中定期拉取配置，支持远程关闭采集和按会话采样。
- **隐私与稳定**：提供用户同意开关，同意前不采集、不写存储。所有接口的内部异常都会被静默处理。
- **单一实例**：同一页面加载多份 SDK（例如微前端、远程组件）时共用 `window` 上的同一个实例。

#### 使用场景

- 统计业务系统的 PV、UV、在线人数和入口来源
- 发现前端异常并串联到对应的后端请求
- 借助上传的 Source Map 把线上报错还原到源码位置
- 回溯某个访客会话内的操作轨迹
- 在营销页或控制台中做轻量埋点


### 示例

#### 示例样式

```scss
.audit-demo-panel {
  padding: 16px;
  border: 1px solid rgba(128, 128, 128, 0.3);
  border-radius: 8px;
}
```

#### 示例代码

- 基础采集
- 初始化 SDK，体验上下文、埋点、自动点击采集、错误上报与会话轮换。上报接口为本地模拟。
- _AuditBrowser(@kne/current-lib_audit-browser)[import * as _AuditBrowser from "@kne/audit-browser"],antd(antd)

```jsx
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

```

- 错误边界与用户同意
- 使用 ErrorBoundary 捕获渲染错误，并通过 setConsent 控制是否上报。上报接口为本地模拟。
- _AuditBrowser(@kne/current-lib_audit-browser)[import * as _AuditBrowser from "@kne/audit-browser"],_AuditBrowserReact(@kne/current-lib_audit-browser/dist/react)[import * as _AuditBrowserReact from "@kne/audit-browser/dist/react"],antd(antd)

```jsx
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
          <Typography.Text>{last ? &#96;已上报 [${last.payload.errorType}] ${last.name}: ${last.payload.message}&#96; : '尚未上报任何错误'}</Typography.Text>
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

```

### API

以下方法支持具名导入或通过默认导出对象调用，例如 `import { init, track } from '@kne/audit-browser'`。未初始化时调用任何方法都是安全的空操作，内部异常不会抛出。

通过 `<script src=".../dist/audit.global.js">` 引入时，同样的方法挂在全局对象 `window.KneAudit` 上（不含 `ErrorBoundary`），并与模块方式引入的 SDK 共用实例。

#### init(options)

初始化 SDK 并开始采集。同一页面重复调用会被忽略，需要更换配置时先调用 `shutdown()`。缺少 `endpoint`，或运行环境不支持 `fetch`、`crypto.getRandomValues` 时不会启动。

##### 参数

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| endpoint | `string` | - | 必填，审计接口前缀，如 `/api/v1/audit` 或 `https://host/app/x/api/v1/audit` |
| app | `string` | `null` | 应用标识，同时用于隔离本地存储 |
| env | `string` | `null` | 环境标识，如 `production` |
| release | `string` | `null` | 应用版本号 |
| clientKey | `string` | `null` | 接入独立部署的审计中心时填写，由中心分配，形如 `pub_xxx`。会随上报批次和配置请求发送，并用于隔离本地存储。此时 `app` 和 `env` 以中心登记的为准 |
| consent | `boolean` | `true` | 为 `false` 时不采集、不拉取配置、不写存储，等待 `setConsent(true)` |
| tracePropagationTargets | `(string \| RegExp)[]` | `[]` | 除同源外需要注入链路头的接口。字符串为地址前缀（按路径边界匹配，如 `https://api.example.com/v1`），正则匹配完整地址 |
| resolveRoute | `(location) => string` | - | 自定义路由模板。返回值变化也会记为新的页面浏览，可用于按关键参数区分页面。未返回时按路径生成（Hash 路由形如 `/#/orders/:id`），ID 类片段替换为 `:id` |
| autoTrack | `boolean \| object` | `true` | 自动采集开关。`false` 全部关闭，也可按下列键单独关闭 |

##### autoTrack 配置

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| pageview | `boolean` | `true` | 页面浏览 `pageview` 与停留时长 `pageleave` |
| click | `boolean` | `true` | 带 `data-audit` 属性元素的点击 |
| error | `boolean` | `true` | JS 错误与未处理的 Promise 异常 |
| resource | `boolean` | `true` | 图片、脚本、样式等资源加载失败 |
| perf | `boolean` | `true` | 页面性能与资源耗时。上报 `navigation`（TTFB、首次绘制、首屏、LCP、DOM Ready、页面加载，归属最初打开的页面，单页应用内的路由切换不计）和 `resources`（含 CDN 资源的次数、失败、慢请求、耗时与压缩后大小）。LCP 在首次点击、按键或触摸后不再更新。页面尚未 load 完就切到后台时，等 load 后再上报页面耗时。资源明细最多保留 50 条，超过 400 条后仍累计次数；失败资源始终按地址去重。跨域资源须返回 `Timing-Allow-Origin` 响应头，浏览器才会提供大小 |
| presence | `boolean` | `true` | 页面可见时的在线心跳 |
| api | `boolean` | `true` | 第三方请求与网络失败的 `client_api` 摘要 |
| trace | `boolean` | `true` | 注入链路请求头 |

#### 方法

| 方法 | 参数 | 返回值 | 描述 |
|------|------|-------|------|
| track | `(name: string, props?: object)` | `void` | 上报自定义事件。最多 20 个属性，只保留字符串、数字、布尔和 `null` |
| captureError | `(error: any, options?: object)` | `void` | 手动上报错误，`options` 见下表 |
| setContext | `(context: object)` | `void` | 合并到之后每批上报的 `context`，最多 20 个标量字段，传 `null` 删除对应字段。ASCII 的 `bizId` 会随链路头发送 |
| identify | `(label: string)` | `void` | 设置会话的展示标签 `context.label`，传空值清除。真实身份由服务端根据业务请求绑定 |
| resetSession | - | `string \| null` | 轮换会话并清除展示标签，用于退出登录或切换账号，返回新的会话 ID |
| setConsent | `(consent: boolean)` | `void` | 开启或停止采集。撤回同意会丢弃未发送事件，并删除本地保存的访客与会话信息 |
| flush | - | `Promise<void>` | 立即发送缓冲中的事件 |
| shutdown | - | `Promise<void>` | 发送剩余事件，停止采集并还原被包装的全局方法 |
| getSessionId | - | `string \| null` | 获取当前会话 ID，未开始采集时为 `null` |

在同意之前调用的 `setContext` 和 `identify` 只保留在内存中，同意后生效。

##### captureError options

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| errorType | `string` | `'js'` | 可选 `js`、`promise`、`react`、`resource`、`api` |
| traceId | `string` | `null` | 关联的链路 ID（32 位小写十六进制），可取自响应头 `x-audit-trace-id` |
| source | `string` | `null` | 出错文件地址 |
| lineno | `number` | `null` | 行号 |
| colno | `number` | `null` | 列号 |
| fingerprint | `string` | - | 自定义错误归类标识，最长 200 字符。供服务端按该值归类错误，不传时由服务端自动生成 |
| componentStack | `string` | - | 组件栈，最长 2000 字符，通常由 `ErrorBoundary` 自动填写 |

#### ErrorBoundary

捕获 React 渲染错误并以 `errorType: 'react'` 上报，同时附带组件栈 `componentStack`（最长 2000 字符）。`react` 是可选依赖，该组件需从单独入口引入：

```js
import { ErrorBoundary } from '@kne/audit-browser/dist/react';

<ErrorBoundary fallback={({ reset }) => <button onClick={reset}>重试</button>}>
  <App />
</ErrorBoundary>;
```

##### 属性

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| children | `ReactNode` | `null` | 被保护的内容 |
| fallback | `ReactNode \| ({ error, reset }) => ReactNode` | `null` | 出错后展示的内容，调用 `reset` 重新渲染 |
| onError | `(error, info) => void` | - | 捕获错误后的回调，`info.componentStack` 为组件栈 |

#### 自动采集事件

| type | name | payload | 描述 |
|------|------|-------|------|
| track | `pageview` | `{}` | 路径变化时记录；仅普通锚点或查询参数变化不记录 |
| track | `pageleave` | `{ durationMs }` | 离开页面、关闭页面时记录可见停留时长，上限 30 分钟 |
| track | `click` | `{ target }` | `target` 为 `data-audit` 的属性值 |
| error | 错误类型名 | `{ errorType, message, stack, source, lineno, colno, debugIds?, fingerprint?, componentStack? }` | 同一自动采集错误在当前会话最多上报 5 次 |
| client_api | `METHOD url` | `{ method, url, statusCode, durationMs, error }` | 地址去掉查询参数并模板化，网络失败时 `statusCode` 为 0，主动取消的请求不上报 |
| presence | `presence` | `{}` | 在线心跳，不延续会话 |

错误 `payload` 中带 `?` 的字段只在有值时出现，不支持这些字段的旧版服务端会忽略它们：

| 属性 | 类型 | 上限 | 描述 |
|------|------|-------|------|
| debugIds | `{ [scriptUrl]: string }` | 10 项，合计 2000 字符 | 取自 `window._kneDebugIds`，只包含本次上报堆栈中出现的脚本地址 |
| fingerprint | `string` | 200 字符 | `captureError` 传入的自定义归类标识 |
| componentStack | `string` | 2000 字符 | 组件栈 |

这些字段由页面上创建实例的那份 SDK 负责校验。同一页面混用新旧版本时，如果先初始化的是旧版，则不会附带这些字段，错误照常上报。

第三方请求指既不同源、也不在 `tracePropagationTargets` 中的请求。跨域接口接入链路头前，服务端需允许 `x-audit-trace-id`、`x-audit-session-id`、`x-audit-biz-id` 请求头，并暴露 `x-audit-trace-id` 响应头。

#### 会话与远程配置

页面切换、点击、按键以及调用 `track`、`captureError` 会延续会话。超过无活动时限后，下一次使用会话时生成新 ID。

客户端会等待首次配置返回（最多 3 秒）后再发送事件；等待期间页面被隐藏或调用 `shutdown()` 时按当前配置直接发送。拉取失败时沿用现有配置。远程关闭或当前会话未被采样时，不采集事件也不注入链路头。

| 配置项 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| enabled | `boolean` | `true` | 采集总开关 |
| sampleRate | `number` | `1` | 按会话采样的比例，0 到 1 |
| perfSampleRate | `number` | `1` | 前端性能的采样比例，0 到 1，独立于 `sampleRate`；后端下发时优先生效 |
| flushInterval | `number` | `5000` | 定时发送间隔（毫秒） |
| batchSize | `number` | `20` | 单批事件数，最大 50 |
| presenceInterval | `number` | `60000` | 心跳间隔（毫秒） |
| sessionTimeout | `number` | `1800000` | 会话无活动超时（毫秒） |
| configInterval | `number` | `300000` | 配置刷新间隔（毫秒） |

缓冲区最多保留 200 条事件。遇到网络错误、429 或 5xx 时最多重试 3 次，其他 4xx 直接丢弃。

#### 命令行工具 kne-audit-sourcemap

随包安装的 Node.js 命令行工具，不依赖其他包。会递归查找目录下的 `*.js.map`、`*.mjs.map`、`*.cjs.map`。

```bash
kne-audit-sourcemap inject <dir>
kne-audit-sourcemap upload <dir> --endpoint <prefix-url> --release <release> [--app <app>] [--url-prefix <prefix>] [--inject] [--remove]
```

| 命令 | 参数 | 描述 |
|------|------|------|
| inject | `<dir>` | 为每个有对应 Source Map 的脚本注入 debug id，可重复执行 |
| upload | `<dir>` | 上传目录下的 Source Map |

##### upload 参数

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| --endpoint | `string` | - | 必填，含协议和域名的审计接口前缀，实际请求 `POST <endpoint>/sourcemap/push` |
| --release | `string` | - | 必填，版本号，与 SDK 的 `release` 一致 |
| --app | `string` | - | 应用标识，接入审计中心时必填 |
| --url-prefix | `string` | - | 路径前缀。上传的 `file` 为前缀加去掉 `.map` 的相对路径，如 `static/js/main.js` |
| --key | `string` | 环境变量 `AUDIT_SOURCEMAP_KEY` | 上传密钥，通过 `Authorization: Bearer` 发送。建议使用环境变量，避免出现在命令历史和进程列表中 |
| --inject | `boolean` | `false` | 上传前先执行注入 |
| --remove | `boolean` | `false` | 删除上传成功的 `.map` 文件，失败的文件保留 |

##### 构建要求

- 建议使用隐藏的 Source Map，例如 webpack 的 `devtool: 'hidden-source-map'` 或 Vite 的 `build.sourcemap: 'hidden'`，并配合 `--remove`，避免 `.map` 文件被部署。
- `GENERATE_SOURCEMAP=false` 不会生成 Source Map。目录下找不到任何 Source Map 时命令会报错。
- 注入应在构建或二次压缩完成之后、计算 SRI 摘要和部署之前执行；注入后不要再压缩脚本。

##### 注入规则

- 在脚本首行插入一段自包含代码，运行时把脚本地址和 debug id 登记到 `self._kneDebugIds`。优先读取 `document.currentScript.src`，取不到时（如 ES Module、Worker）从 `new Error().stack` 解析。首行开头有 `'use strict'` 等指令时会保留其作用。
- 同步修正 `mappings` 中首行的列偏移，服务端无需再做补偿。之后若在构建中拼接多个脚本，需自行保证 Source Map 与拼接结果一致，已含注入代码的脚本不会被再次注入。
- 在 Source Map 中写入 `debug_id`，并在脚本末尾追加 `//# debugId=<id>` 注释（有 `sourceMappingURL` 时放在它前面）。id 优先沿用 Source Map 中已有的合法值，否则根据内容生成。
- 含 `sections` 的索引型 Source Map、找不到对应脚本或以 `#!` 开头的脚本会跳过注入并输出提示，这些 Source Map 仍会照常上传。
- 脚本已注入但 Source Map 中的 `debug_id` 不一致时报错，需要重新构建。

##### 请求与退出码

请求体为 `{ app?, release, file, debugId?, contentGzip }`，其中 `contentGzip` 是 gzip 压缩后的 base64 字符串。响应支持直接返回对象，或包装为 `{ code, data, msg }`（`code` 为 `0` 或 `200` 视为成功）。

最多并发上传 4 个文件。网络错误、429 和 5xx 最多重试 3 次，其他错误不重试。全部成功时退出码为 `0`，参数错误或任一文件失败时为 `1`。

<!--END_SECTION:DOC_MD-->
