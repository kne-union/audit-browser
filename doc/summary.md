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

### 通过 script 标签接入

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

### 上传 Source Map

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

### 主要特性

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

### 使用场景

- 统计业务系统的 PV、UV、在线人数和入口来源
- 发现前端异常并串联到对应的后端请求
- 借助上传的 Source Map 把线上报错还原到源码位置
- 回溯某个访客会话内的操作轨迹
- 在营销页或控制台中做轻量埋点
