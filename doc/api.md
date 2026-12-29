以下方法支持具名导入或通过默认导出对象调用，例如 `import { init, track } from '@kne/audit-browser'`。未初始化时调用任何方法都是安全的空操作，内部异常不会抛出。

通过 `<script src=".../dist/audit.global.js">` 引入时，同样的方法挂在全局对象 `window.KneAudit` 上（不含 `ErrorBoundary`），并与模块方式引入的 SDK 共用实例。

### init(options)

初始化 SDK 并开始采集。同一页面重复调用会被忽略，需要更换配置时先调用 `shutdown()`。缺少 `endpoint`，或运行环境不支持 `fetch`、`crypto.getRandomValues` 时不会启动。

#### 参数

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

#### autoTrack 配置

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| pageview | `boolean` | `true` | 页面浏览 `pageview` 与停留时长 `pageleave` |
| click | `boolean` | `true` | 带 `data-audit` 属性元素的点击 |
| error | `boolean` | `true` | JS 错误与未处理的 Promise 异常 |
| resource | `boolean` | `true` | 图片、脚本、样式等资源加载失败 |
| presence | `boolean` | `true` | 页面可见时的在线心跳 |
| api | `boolean` | `true` | 第三方请求与网络失败的 `client_api` 摘要 |
| trace | `boolean` | `true` | 注入链路请求头 |

### 方法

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

#### captureError options

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| errorType | `string` | `'js'` | 可选 `js`、`promise`、`react`、`resource`、`api` |
| traceId | `string` | `null` | 关联的链路 ID（32 位小写十六进制），可取自响应头 `x-audit-trace-id` |
| source | `string` | `null` | 出错文件地址 |
| lineno | `number` | `null` | 行号 |
| colno | `number` | `null` | 列号 |

### ErrorBoundary

捕获 React 渲染错误并以 `errorType: 'react'` 上报。`react` 是可选依赖，该组件需从单独入口引入：

```js
import { ErrorBoundary } from '@kne/audit-browser/dist/react';

<ErrorBoundary fallback={({ reset }) => <button onClick={reset}>重试</button>}>
  <App />
</ErrorBoundary>;
```

#### 属性

| 属性 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| children | `ReactNode` | `null` | 被保护的内容 |
| fallback | `ReactNode \| ({ error, reset }) => ReactNode` | `null` | 出错后展示的内容，调用 `reset` 重新渲染 |
| onError | `(error, info) => void` | - | 捕获错误后的回调，`info.componentStack` 为组件栈 |

### 自动采集事件

| type | name | payload | 描述 |
|------|------|-------|------|
| track | `pageview` | `{}` | 路径变化时记录；仅普通锚点或查询参数变化不记录 |
| track | `pageleave` | `{ durationMs }` | 离开页面、关闭页面时记录可见停留时长，上限 30 分钟 |
| track | `click` | `{ target }` | `target` 为 `data-audit` 的属性值 |
| error | 错误类型名 | `{ errorType, message, stack, source, lineno, colno }` | 同一自动采集错误在当前会话最多上报 5 次 |
| client_api | `METHOD url` | `{ method, url, statusCode, durationMs, error }` | 地址去掉查询参数并模板化，网络失败时 `statusCode` 为 0，主动取消的请求不上报 |
| presence | `presence` | `{}` | 在线心跳，不延续会话 |

第三方请求指既不同源、也不在 `tracePropagationTargets` 中的请求。跨域接口接入链路头前，服务端需允许 `x-audit-trace-id`、`x-audit-session-id`、`x-audit-biz-id` 请求头，并暴露 `x-audit-trace-id` 响应头。

### 会话与远程配置

页面切换、点击、按键以及调用 `track`、`captureError` 会延续会话。超过无活动时限后，下一次使用会话时生成新 ID。

客户端会等待首次配置返回（最多 3 秒）后再发送事件；等待期间页面被隐藏或调用 `shutdown()` 时按当前配置直接发送。拉取失败时沿用现有配置。远程关闭或当前会话未被采样时，不采集事件也不注入链路头。

| 配置项 | 类型 | 默认值 | 描述 |
|------|------|-------|------|
| enabled | `boolean` | `true` | 采集总开关 |
| sampleRate | `number` | `1` | 按会话采样的比例，0 到 1 |
| flushInterval | `number` | `5000` | 定时发送间隔（毫秒） |
| batchSize | `number` | `20` | 单批事件数，最大 50 |
| presenceInterval | `number` | `60000` | 心跳间隔（毫秒） |
| sessionTimeout | `number` | `1800000` | 会话无活动超时（毫秒） |
| configInterval | `number` | `300000` | 配置刷新间隔（毫秒） |

缓冲区最多保留 200 条事件。遇到网络错误、429 或 5xx 时最多重试 3 次，其他 4xx 直接丢弃。
