# OpenKVM Web 管理台 (`web/`)

基于 React 19、TypeScript、React Router 和 Vite 构建的 OpenKVM 控制端前端管理台，完整对接 [HTTP API](../docs/api.md) 与[前端开发交接文档](../docs/frontend-handoff.md)。

## 安装与启动

在 `web/` 目录下执行：

```bash
# 1. 安装依赖（已包含 package-lock.json）
npm install

# 2. 启动开发服务器（默认端口 9000，将 /v1 与 /healthz 代理到 http://127.0.0.1:8080）
npm run dev

# 联调自定义 Compose 端口时，将 OPENKVM_API_PORT 传给开发进程（也可写入 web/.env.local）：
# OPENKVM_API_PORT=18080 npm run dev
# 指向其他控制端时，VITE_API_TARGET 优先：
# VITE_API_TARGET=http://192.0.2.10:8080 npm run dev
```

## 生产构建与测试

```bash
# 类型检查与生产构建（输出至 web/dist/）
npm run build

# 预览生产构建
npm run preview

# 运行前端集成测试（Vitest + React Testing Library）
npm test
```

## API 代理配置

- 开发环境的代理目标优先取 `VITE_API_TARGET`，其次使用 `127.0.0.1` 和开发进程的 `OPENKVM_API_PORT`，默认端口为 8080。浏览器始终同源请求 `/v1/` 与 `/healthz`。[Vite 配置](vite.config.ts)
- Compose 管理台默认使用 HTTP。可在 `deploy/web.env` 填写证书和私钥 URL 启用 HTTPS。两种模式均由 Nginx 同源代理 `/v1/` 与 `/healthz`，支持流式上传镜像。[配置前端 HTTPS 证书](../deploy/README.md#配置前端-https-证书)

## 已实现页面与流程

1. **会话与项目切换**：`POST /v1/sessions` 登录、`GET /v1/me` 校验、`DELETE /v1/sessions/current` 注销、401 自动清理会话、429 限流提示；项目切换通过路由作用域与 `AbortController` 取消旧请求并丢弃迟到响应。
2. **虚拟机列表、详情与电源操作**：展示资源 `status` 与 `runtime.power_state`、`node_id`（缺省归属 `local`）、OVN `port.ipv4`/`port.mac`/`port.chassis`；接入 `start`、`shutdown`、`stop`、`reboot`、`suspend`、`resume` 并在 202 后轮询 `/runtime` 确认状态变化（正常关机等待期间保留最近观测值）。
3. **创建、存储与镜像**：raw 镜像登记 (`spec.size_bytes`) 与 `XMLHttpRequest` 流式上传进度及 `sha256` 展示、带认证下载、离线系统盘快照与取消快照、数据卷创建/挂卸、项目配额与成员管理。
4. **网络、安全组、浮动 IP 与迁移**：OVN/NAT 网络创建、安全组规则整体替换、VM 安全组绑定替换、浮动 IP 分配/绑定/解绑/释放（含 409 防护）、冷热迁移状态机（`queued → transferring → committing → succeeded / rolled_back`）与页面刷新后恢复跟踪。
5. **管理员运维**：宿主机信息 (`/v1/host`)、计算节点注册/启停调度/退役、外网网关探活（含 `stale` 标记）、租户网络活动网关 (`active_chassis`)、告警、游标分页事件以及 Webhook 配置/投递尝试详情/人工重试。

## 真实环境验收

保留的 Compose 和 KVM 环境已通过管理台验证 raw 镜像上传中断、原 ID 重传和下载校验、系统盘快照、无公钥创建及 ACPI 正常关机。桌面与手机视口共 14 组发布前后截图和布局一致。另在独立 OVN 控制端通过管理台验证了安全组创建、规则替换和浮动 IP 分配。[管理台发布验收](../docs/acceptance/2026-12-04-web-release.md) · [部署与历次验收](../deploy/README.md)

新版管理台发起的双节点冷迁、热迁及跨节点浮动 IP 绑定/解绑仍需在双节点共享存储环境联调。现有双隔离节点已覆盖后端真实迁移与流量，双物理机的网络路径和负载表现仍待复核。[双节点 KVM 验收](../docs/acceptance/2026-12-03-kvm.md) · [TCP 与 UDP 对照](../docs/acceptance/2026-12-04-http-replay.md)
