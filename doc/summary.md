`@kne/audit-browser` 是配合 `@kne/fastify-audit` 使用的浏览器采集 SDK，负责收集页面浏览、用户行为、前端错误和浏览器侧的接口情况，并通过链路请求头把前端会话与后端日志关联起来。主入口不依赖任何框架，React 错误边界从单独入口引入。

### 快速接入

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

### 主要特性

- **页面与流量**：自动记录首次加载和单页应用路由切换（History 与 `#/` Hash 路由）的浏览，同一页面不重复计数；停留时长只累计页面可见时间。同时采集来源、UTM 参数和在线心跳。
- **行为与错误**：自动记录带 `data-audit` 属性元素的点击、JS 错误、未处理的 Promise 异常和资源加载失败，并过滤浏览器扩展产生的噪声。点击只上报属性值。
- **前后端关联**：为同源和白名单内的 `fetch`、`XMLHttpRequest` 请求注入 `x-audit-trace-id`、`x-audit-session-id`，设置了 `bizId` 时附带 `x-audit-biz-id`。仅第三方请求和网络失败在前端上报接口摘要。
- **会话管理**：访客 ID 与首访时间持久保存；128 位随机会话 ID 在标签页间共享，30 分钟无活动后轮换，服务端发现身份冲突时也会通知轮换。
- **独立上报**：使用独立的 `fetch` 批量发送，不携带登录凭证，不经过业务请求封装。离线时有限缓存，限流或服务异常时有限重试，页面隐藏时立即发送。
- **远程控制**：启动时及运行中定期拉取配置，支持远程关闭采集和按会话采样。
- **隐私与稳定**：提供用户同意开关，同意前不采集、不写存储。所有接口的内部异常都会被静默处理。
- **单一实例**：同一页面加载多份 SDK（例如微前端、远程组件）时共用 `window` 上的同一个实例。

### 使用场景

- 统计业务系统的 PV、UV、在线人数和入口来源
- 发现前端异常并串联到对应的后端请求
- 回溯某个访客会话内的操作轨迹
- 在营销页或控制台中做轻量埋点
