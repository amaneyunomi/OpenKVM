# OpenKVM 前端开发交接

前端对接独立控制端的 HTTP API。控制端负责鉴权、调度、建立虚拟网络和驱动 libvirt。浏览器只需要一个 API 源地址和当前用户的会话。默认地址为 `http://127.0.0.1:8080`。开发服务器可把 `/v1/`、`/healthz` 代理到该地址，部署时通过同源 HTTPS 反向代理访问。当前路由没有浏览器跨域中间件。端点、请求规格及响应码以 [HTTP API](api.md) 和[路由表](../service/internal/controlplane/routes.go) 为准。

## 会话与项目切换

1. `POST /v1/sessions` 提交 `{"name":"…","password":"…"}`，从 201 响应读取 `token`、`expires_at` 和 `user.admin`。后续请求携带 `Authorization: Bearer <token>`。令牌有效期 12 小时，过期后重新登录。内存保存令牌的客户端刷新页面后需要重新登录。
2. 使用已有会话时先读 `GET /v1/me`，再用 `GET /v1/projects` 获取可访问项目。列表直接返回数组。将当前项目 ID 写入页面路由和缓存键。切换项目或注销时取消旧项目的轮询，并丢弃迟到的响应。
3. 管理员可访问节点、网关、告警、Webhook、用户及项目管理。成员能操作所属项目的资源。项目成员也能提交迁移，但节点列表只供管理员读取。管理员界面可提供节点选择器；成员界面如需开放迁移，提交已知目标节点 ID。服务端会重新验证容量和权限。
4. `DELETE /v1/sessions/current` 成功返回 204。改密会撤销该用户会话。遇到 401 清除本地会话，403 显示权限不足，项目资源的 404 也可能表示成员资格已失效。

## 页面与数据来源

下表以 `P` 表示 `/v1/projects/{project_id}`。项目内所有资源关联均使用 ID，名称用于展示。

| 页面 | 读取 | 写入与完成条件 |
| --- | --- | --- |
| 项目概览、成员与配额 | `GET /v1/projects`、`GET P/quota` 取 `limit` 和 `used` | 成员关系通过 `PUT/DELETE P/members/{user_id}` 修改。修改配额先读再提交完整限额对象 |
| 镜像、网络、卷 | `GET P/images`、`P/networks`、`P/volumes` 及各自详情 | 登记时传 `spec.size_bytes=file.size` 和 `spec.image_format`，再把 File 以 `application/octet-stream` 原样 PUT 到 `P/images/{id}/data`。成功后显示 `sha256`。回到 `awaiting_upload` 可按原格式和长度重传。网络与卷轮询至 `ready` |
| 图形控制台与安装介质 | `GET P/servers/{id}/console`、`DELETE P/servers/{id}/installation-media` | 运行中通过 noVNC 连接同源 WebSocket，使用 `binary` 和 `openkvm.<token>` 子协议。关机后可弹出 ISO 并轮询虚拟机，或在快照请求中选择磁盘格式。[完整接口](api.md#镜像虚拟机快照和迁移) |
| 虚拟机列表、详情 | `GET P/servers`、`GET P/servers/{id}`；就绪后读 `GET P/servers/{id}/runtime` | 创建时提交就绪镜像、网络 ID 以及 `vcpus`、`memory_mib`、`disk_gib`。按需提供卷和安全组 ID。控制端自动选址，详情显示 `node_id`、`port.ipv4` 和 `port.mac`；旧记录省略节点时归属为 `local` |
| 电源、快照和卷挂载 | VM 的 `status` 与 `runtime.power_state` 分别显示 | 正常关机用 `actions/shutdown`，强制断电用 `actions/stop`。电源操作 202 可无响应体，刷新 runtime。快照和卷挂载要求关机，快照请求返回新镜像，轮询其 ID |
| 迁移任务 | VM 详情的 `migration` | POST 到 `P/servers/{id}/migrations`，传 `{"mode":"live","target_node_id":"…"}`。保存返回的 `migration.id` 并轮询同一 VM。冷迁移需关机，热迁移需空闲且运行 |
| 安全组和浮动 IP | `GET P/security-groups`、`GET P/floating-ips` | 安全组规则及 VM 绑定的组列表均为整体替换。浮动 IP 分配返回 201；绑定或解绑返回 200/202，核对最终 `status` 和 `floating_ip.server_id`。释放前须解绑。未绑定地址也占配额 |
| 节点维护 | `GET /v1/nodes`、`GET /v1/nodes/{id}` | 分别显示 `enabled`、`online`、`available` 和 `checked_at`。注册传 libvirt URI；暂停调度、迁走实例后再退役 |
| 网关与通知 | `GET /v1/gateways`、`/v1/gateways/alerts`、`/v1/gateways/events` | 接口状态、上游可达性、健康结论和 `stale` 分栏展示。活动节点取 `networks[].active_chassis`。通知配置和投递列表在 `/v1/gateways/webhook` 下。事件和投递以最后一条 ID 作为下一页 `before`，处理 `attempts` 和人工重试返回的冲突 |

## 请求封装与异步状态

下面的 TypeScript 示例用于同源 JSON 和空响应。调用方传入实际会话令牌，并在页面卸载时传递 AbortSignal。镜像上传直接传 File，下载需单独以字节流读取。

```ts
async function request<T>(path: string, token: string | undefined, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (token) headers.set("Authorization", `Bearer ${token}`)
  const response = await fetch(path, { ...init, headers })
  const raw = await response.text()
  if (!response.ok) {
    let message = raw || response.statusText
    try { message = JSON.parse(raw).error || message } catch { /* 代理可返回纯文本 */ }
    throw Object.assign(new Error(message), { status: response.status })
  }
  return raw ? JSON.parse(raw) as T : undefined
}
```

提交 JSON 时显式传 `Content-Type: application/json` 和 `JSON.stringify(body)`。服务端拒绝未知字段。镜像上传需要显示发送进度时可用 XMLHttpRequest，上传进度结束后仍须等服务端确认。带 Bearer 的镜像下载也需要认证请求。

- `pending` 表示资源操作进行中，详情同时有 `operation`。`ready` 表示资源操作已完成。VM 是否启动由 libvirt 实时返回。资源进入 `error` 时展示 `error` 字段，修正原因后可调用对应资源的 `actions/retry`。
- 迁移展示 `queued → transferring → committing` 及终态。轮询可能跳过中间阶段。`succeeded` 时核对新 `node_id`；`rolled_back` 时展示原因和源端归属。按迁移 ID 区分相邻尝试，完成后刷新容量、虚拟机与浮动 IP 详情。
- 建议对可见的进行中操作每 1–2 秒读取一次详情。终态停止轮询，临时 503 可退避再读。保持同一提交按钮仅有一个在途请求。创建请求超时后先刷新资源列表，重复创建会生成另一个 ID。
- 删除普通资源收到 202 后，保持项目会话，轮询详情至 404，并刷新列表和配额。若同时失去项目访问权，单独提示。同步释放浮动 IP、删除成员等成功可直接返回 204。
- 400 展示字段或规格错误，409 刷新状态并展示冲突原因，422 展示节点探测失败，429 登录限流后可重试。业务错误通常形如 `{"error":"…"}`。列表、详情、错误及可选字段的类型可对照[资源模型](../service/internal/domain/models.go)和[迁移模型](../service/internal/domain/migration.go)。

## 联调验收

| 场景 | 验收观察 |
| --- | --- |
| 管理员与普通成员各登录一次 | 导航和项目列表符合各自权限。切换项目后旧页的资源和轮询结果不串入新项目 |
| 上传镜像、创建 VM、启动并关机 | 文件实际字节数与登记一致；显示资源状态、上传校验和及实时电源状态；空响应正常处理 |
| 热迁、回滚及页面刷新 | 通过同一 VM ID 恢复任务视图，只在核实终态时提示结果；原固定 IP、MAC、浮动地址与安全组绑定可在详情中复核 |
| 更换安全组、绑定和释放浮动 IP | 提交完整组列表；等待异步绑定完成；未解绑释放时显示 409；释放后刷新项目配额 |
| 管理员查看网关故障及投递 | 可区分采样过期、当前活动节点、历史切换原因和各次投递结果；翻页按 ID 衔接 |

当前 API 提供项目资源、运行状态和运维记录。浏览器图形控制台、来宾 CPU 历史曲线、任务推送订阅尚无对应接口。部署所需的 Linux、libvirt、OVN 与存储条件见[开发文档](development.md)。
