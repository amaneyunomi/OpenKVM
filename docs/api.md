# OpenKVM HTTP API

接口使用 JSON。默认服务地址是 `http://127.0.0.1:8080`，下文用 `P` 代表 `/v1/projects/{project_id}`。虚拟机、卷、镜像等路径参数使用资源 ID。管理员可访问所有项目，成员可管理自己所属项目的资源。

bbolt 和 PostgreSQL 18 共用同一套 HTTP API。通过迁移工具完成切换后，客户端可沿用原项目和资源 ID，并继续使用仍有效的 Bearer 令牌。[存储部署与迁移](postgresql.md)

## 认证与错误

```bash
BASE=http://127.0.0.1:8080
read -rsp 'OpenKVM 密码: ' PASSWORD; echo
TOKEN=$(printf '%s' "$PASSWORD" | jq -Rs --arg name admin '{name:$name,password:.}' |
  curl -fsS "$BASE/v1/sessions" -H 'Content-Type: application/json' --data-binary @- | jq -er .token)
unset PASSWORD
api() { curl -fsS -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' "$@"; }
api "$BASE/v1/projects" | jq '.[] | {id,name}'
```

| 方法与路径 | 访问范围 | 请求与成功响应 |
| --- | --- | --- |
| `GET /healthz` | 公开 | `200 {"status":"up"}`，表示 HTTP 服务正在响应 |
| `POST /v1/sessions` | 公开 | `{"name":"admin","password":"…"}` → `201`，返回 `token`、`expires_at`、`user`。令牌有效期 12 小时 |
| `GET /v1/me` | 已登录 | `200` 用户对象，包含 `id`、`name`、`admin`、`disabled` |
| `DELETE /v1/sessions/current` | 已登录 | 注销当前令牌，`204` |

受保护接口要求 `Authorization: Bearer <token>`。JSON 请求体上限 64 KiB，拒绝未知字段。镜像数据接口使用二进制流。处理器的错误响应形如 `{"error":"project quota exceeded"}`。

| 状态码 | 客户端处理 |
| --- | --- |
| `400`、`413` | 修正字段、规格或上传大小。镜像二进制长度应与登记值完全一致 |
| `401`、`403`、`404` | 分别检查令牌、所需角色、项目成员资格和资源 ID。不可访问的项目或跨项目资源通常返回 `404` |
| `409` | 当前状态、引用、身份、容量或配额存在冲突，先查看相应资源或节点 |
| `422`、`429` | 节点注册探测未通过，或登录并发达到上限 |
| `500`、`503` | 查控制端日志，或检查 libvirt、共享存储、OVN 和节点连通性 |

## 用户、项目和配额

| 方法与路径 | 访问范围 | 请求与成功响应 |
| --- | --- | --- |
| `GET /v1/users`、`POST /v1/users` | 管理员 | `200` 用户数组。创建传 `name`、`password`、可选 `admin`，返回 `201` 用户 |
| `PATCH /v1/users/{id}` | 本人或管理员 | `{"password":"…"}` 或管理员设置 `{"disabled":true}`，返回 `200` 用户并撤销该用户的会话。密码长度为 12–1024 字节 |
| `DELETE /v1/users/{id}` | 管理员 | 删除用户、成员资格和会话，`204`。删除当前管理员返回 `409` |
| `GET /v1/projects` | 已登录 | `200` 可访问的项目数组。项目包含 `id`、`name`、`members`、`quota` |
| `POST /v1/projects`、`DELETE P` | 管理员 | `{"name":"team-a"}` → `201` 项目。删除空项目 → `204` |
| `PUT P/members/{user_id}`、`DELETE P/members/{user_id}` | 管理员 | 授予或撤销成员资格，无请求体，`204` |
| `GET P/quota`、`PUT P/quota` | 项目成员可查，管理员可改 | `200 {"limit":{…},"used":{…}}`。PUT 请求体直接传限额对象 |

新项目默认限额如下。更新时提交完整对象。省略原有计算、存储或网络字段会将相应限额设为 0。为兼容旧客户端，省略 `floating_ips` 会保留该项现有限额。显式传 `0` 可禁止新增浮动 IP，现有用量已超过新限额时返回 `409`。

```json
{"servers":20,"vcpus":64,"memory_mib":131072,"disk_gib":1024,"networks":16,"images":32,"volumes":64,"floating_ips":16}
```

## 节点与退役

以下接口仅管理员可用。

| 方法与路径 | 请求与成功响应 |
| --- | --- |
| `GET /v1/host` | `200` 本地 libvirt 的节点信息，键值取自 `virsh nodeinfo` |
| `POST /v1/nodes` | `{"name":"compute-b","uri":"qemu+ssh://operator@compute-b/system"}` → `201` 节点。支持 SSH 端口。注册检查宿主机 UUID、x86-64 KVM 和共享磁盘目录 |
| `GET /v1/nodes`、`GET /v1/nodes/{id}` | `200` 节点视图数组或单个视图。包括 `enabled`、`online`、`checked_at`、`host_uuid`、`total`、`reserved`、`available`、`shared_disk_available_gib`，可选 `ovn_chassis`。计算容量以 `vcpus` 和 `memory_mib` 表示 |
| `PATCH /v1/nodes/{id}` | `{"enabled":false}` 暂停接收新工作，`{"enabled":true}` 恢复，`200` 节点 |
| `DELETE /v1/nodes/{id}` | 同步退役远端节点。成功清理该节点空闲网络副本并注销后返回 `204`，之后按 ID 查询返回 `404` |

维护时先暂停调度并迁走虚拟机，再调用 DELETE。驻留虚拟机、当前迁移、快照或未就绪的网络会令退役返回 `409`。开始清理后发生宿主机错误返回 `503`，节点保持禁用。修复后重复 DELETE 会继续处理剩余副本。其他节点的网络、浮动 IP 和安全组继续保留。移除最后一份副本后，项目网络仍可用，`network_nodes` 为 `[]`，后续创建虚拟机时按需重建。内置 `local` 节点支持禁用。

## 项目资源

通用集合 `P/{kind}` 支持 `servers`、`networks`、`volumes`、`images` 和 `security-groups`。浮动 IP 使用后文的专用分配和释放接口。

| 方法与路径 | 请求与成功响应 |
| --- | --- |
| `GET P/{kind}`、`GET P/{kind}/{id}` | `200` 资源数组或单个资源。公共字段包括 `id`、`project_id`、`kind`、`name`、`spec`、`status`、`created_at` |
| `POST P/{kind}` | `{"name":"…","spec":{…}}` → `202` 和新资源。每次 POST 生成新 ID。请求超时后应先查询资源列表再决定是否重试 |
| `DELETE P/{kind}/{id}` | `202` 和资源。引用仍存在时返回 `409`。轮询详情直到 `404` 确认删除完成 |
| `POST P/{kind}/{id}/actions/{action}` | 所有资源支持 `action=retry`。对 `error` 状态重新执行原操作，成功受理返回 `202` 空响应。先根据 `operation`、资源 ID 和宿主机日志处理故障。虚拟机另支持下文的电源操作 |

`pending` 表示异步操作尚在执行。`ready` 可使用。`error` 时同时读取 `operation` 和 `error`。镜像登记后为 `awaiting_upload`，上传中为 `uploading`。虚拟机的实时电源状态单独查询。

时间戳使用 RFC 3339 字符串，小数秒位数可变。PostgreSQL 读回的资源 `created_at` 精确到微秒，创建响应与随后查询结果的末几位可能不同。客户端可用资源 `id` 关联两次响应。

| 资源 | 创建规格 |
| --- | --- |
| `networks` | 可省略 `spec`，或传 `{"network_mode":"ovn"}` / `{"network_mode":"nat"}`。配置了 OVN 北向库时默认 OVN。响应 `cidr` 为平台分配的 IPv4 /24 |
| `images` | `{"size_bytes":1048576,"image_format":"qcow2"}`，填写上传文件的字节长度。格式支持 `raw`（省略时的默认值）、`iso`、`qcow2`、`vhdx`、`vmdk`。登记后上传 |
| `volumes` | `{"disk_gib":20}`，范围 1–65536 GiB |
| `servers` | 必填 `image_id`、`network_id`、`vcpus`（1–256）、`memory_mib`（128–4194304）、`disk_gib`（1–65536）。可传 `volume_ids`（最多 24 个）、`security_group_ids` 和 `ssh_public_key`。镜像与网络须在本项目中就绪，系统盘须容纳镜像 |
| `security-groups` | 可传 `{"rules":[…]}`。创建后可整体替换规则。需要配置 OVN |

例如，在已有就绪镜像和网络的项目中创建虚拟机，然后查看调度结果。

```bash
# 先将 PROJECT_ID、IMAGE_ID、NETWORK_ID 设为实际资源 ID
P="$BASE/v1/projects/$PROJECT_ID"
BODY=$(jq -n --arg image "$IMAGE_ID" --arg net "$NETWORK_ID" \
  '{name:"web-01",spec:{image_id:$image,network_id:$net,vcpus:2,memory_mib:2048,disk_gib:20}}')
VM_ID=$(api -X POST "$P/servers" -d "$BODY" | jq -er .id)
api "$P/servers/$VM_ID" | jq '{id,status,operation,error,node_id,port}'
```

## 镜像、虚拟机、快照和迁移

| 方法与路径 | 请求与成功响应 |
| --- | --- |
| `PUT P/images/{id}/data` | 以 `application/octet-stream` 提交已登记格式的完整文件。`200` 返回就绪镜像及 `sha256`。格式校验失败返回 `400`，回到 `awaiting_upload` 后可用相同格式和长度重传 |
| `GET P/images/{id}/data` | `200` 原始字节，`ETag` 为镜像 SHA-256，附件名为 `{id}.{格式}`。支持 Range 分段下载，镜像须就绪 |
| `POST P/images/{id}/download-tickets` | 无请求体 → `201` `{"url":"/v1/image-downloads/<票据>","expires_at":"…"}`。镜像须就绪，否则 `409`。票据供浏览器原生下载使用，避免把大文件读入页面内存 |
| `GET /v1/image-downloads/{ticket}` | 无需 `Authorization`。`200`/`206` 返回与 `GET P/images/{id}/data` 相同的字节、`ETag` 和 Range 支持，附件名为 `{镜像名}.{格式}`（非 ASCII 名称按 RFC 5987 编码）。票据 60 秒内可重复使用（便于断点续传），过期或无效返回 `404` |
| `GET P/servers/{id}/console` | 同源 WebSocket 升级，成功返回 `101`，以二进制帧双向传输 RFB。虚拟机须就绪且正在运行 |
| `POST P/servers/{id}/actions/enable-console` | 为已关机的旧实例启用图形控制台，无请求体，成功返回 `202` 空响应。已有 OpenKVM 控制台时可重复调用 |
| `DELETE P/servers/{id}/installation-media` | 关机后弹出 ISO，无请求体。`202` 返回虚拟机，轮询至 `ready` 后 `spec.image_id` 与 `spec.image_format` 省略，种子盘保留。运行中或没有安装 ISO 时返回 `409` |
| `GET P/servers/{id}/runtime` | `200 {"power_state":"running"}`，取值来自 libvirt，例如 `shut off` |
| `POST P/servers/{id}/actions/{action}` | `start`、`shutdown`、`stop`、`reboot`、`suspend`、`resume`。无请求体，`202` 空响应。`shutdown` 要求来宾配合，`stop` 强制断电 |
| `PUT P/servers/{id}/volumes/{volume_id}`、`DELETE P/servers/{id}/volumes/{volume_id}` | 关机状态挂载或卸载项目卷，无请求体。`202` 返回虚拟机。查看 `spec.volume_ids` 确认结果 |
| `POST P/servers/{id}/snapshots` | `{"name":"installed","image_format":"qcow2"}` → `202` 新镜像。支持 `raw`（默认）、`qcow2`、`vhdx`、`vmdk`。源虚拟机须关机，只复制系统盘。轮询新镜像至 `ready` 后下载或克隆 |
| `POST P/servers/{id}/migrations` | `{"target_node_id":"…","mode":"live"}` 或 `cold` → `202` 虚拟机。查询同一虚拟机详情中的 `migration` |

删除虚拟机前应解绑浮动 IP。后台按名称和 UUID 核对 libvirt 域，再按 UUID 执行删除。身份冲突会使异步删除进入 `error` 并保留系统盘。修正域身份后可重试。独立数据卷随虚拟机删除而解除关联，继续归项目所有。

创建虚拟机时仅传镜像 ID，服务端从镜像派生格式。已就绪的 QCOW2、VHDX、VMDK 镜像在 `spec.virtual_size_bytes` 中返回磁盘虚拟容量，系统盘至少需要这么大。RAW 使用文件长度。ISO 安装创建空系统盘，由用户根据来宾系统需求指定容量。就绪镜像的 `spec.size_bytes` 均为可下载文件的实际字节数。上传镜像按文件长度计入配额，系统盘快照按源盘容量预留。

管理台下载镜像时先用登录令牌申请下载票据，再把返回的 `url` 交给浏览器原生下载，文件直接流式写入磁盘。票据是 32 字节随机值，控制端只在内存中保存其摘要及所属会话、项目、镜像和 SHA-256，控制端重启后全部失效。每次请求都会重新校验会话、项目成员资格和镜像状态：注销、改密或禁用用户后返回 `401`，移出项目或删除镜像后返回 `404`，镜像内容变化返回 `409`。票据会出现在浏览器下载记录和反向代理访问日志的路径中，有效期只有 60 秒；已开始的传输不受过期影响。脚本和命令行客户端可继续携带 `Authorization` 调用 `GET P/images/{id}/data`。

浏览器连接控制台时在 `Sec-WebSocket-Protocol` 中提供 `binary, openkvm.<登录令牌>`。服务端选中 `binary`，令牌只随握手头发送。客户端应使用管理台同源地址，HTTP 对应 `ws`，HTTPS 对应 `wss`。会话无效返回 `401`，项目或虚拟机不可见返回 `404`，本机虚拟机未运行或控制台不可用返回 `409`。会话撤销、项目权限或节点归属变化会关闭连接。[镜像安装与代理配置](images.md)

快照排队或转换中，可以对**镜像 ID** 发 DELETE。接口返回 `202`，`operation` 为 `cancel_snapshot`。已开始的转换退出并清理产物后，镜像查询返回 `404`。这段时间源虚拟机仍受保护，其他虚拟机可以独立操作。

使用快照作为 `POST P/servers` 的 `image_id` 时，控制端在新系统盘上清理 `/root/.ssh/` 和 `/home/*/.ssh/` 中的 `authorized_keys`、`authorized_keys2`。提供 `spec.ssh_public_key` 时，由支持 NoCloud 的来宾在首次启动时安装该公钥。省略公钥时同样清理上述文件。自定义授权路径和外部 SSH 授权服务遵循来宾自身配置。

冷迁移要求源端已关机，热迁移要求持久虚拟机正在运行且没有进行中的 libvirt 作业。目标须有足够 vCPU、内存和相同绝对路径的共享存储。OVN 迁移会核对所有已注册节点的 system-id，包括暂停调度的节点。目的标识重复返回 `409`，无法可靠探测返回 `503`。任务派发前再次发现冲突则回滚。`migration.stage` 依次可能出现 `queued`、`transferring`、`committing`，最终为 `succeeded` 或 `rolled_back`。归属未确认期间保留两端预留并继续核验。成功后 `node_id` 更新，OVN 端口沿用原 IP、MAC、安全组与浮动 IP 绑定。

OVN 热迁移的 `migration.udp_guard=true` 表示 worker 已持久化目标 TAP 的 UDP 切换规则清理责任。启用恢复期 UDP 优化时，还会返回 `migration.udp_recovery=true`，用于在控制端重启后继续核验并清理该次迁移的目标队列和过滤器。两个字段均由服务端设置，核实唯一归属、完成清理并提交或回滚后省略。目标预检或队列准备失败时，worker 会在发布双端绑定前终止迁移。

## 安全组和浮动 IPv4

| 方法与路径 | 请求与成功响应 |
| --- | --- |
| `PUT P/security-groups/{id}/rules` | `{"rules":[{"direction":"ingress","protocol":"tcp","remote_cidr":"203.0.113.0/24","port_min":443,"port_max":443}]}` → `202` 安全组 |
| `PUT P/servers/{id}/security-groups` | `{"security_group_ids":["组ID"]}` → `202` 虚拟机。传空数组移除所有组 |
| `POST P/floating-ips` | `{}` 或 `{"name":"web-public"}` → `201` 就绪资源，地址在 `floating_ip.address` |
| `GET P/floating-ips`、`GET P/floating-ips/{id}` | `200` 地址列表或详情，绑定时含 `floating_ip.server_id`、`floating_ip.network_id` |
| `PUT P/floating-ips/{id}/binding`、`DELETE P/floating-ips/{id}/binding` | PUT 传 `{"server_id":"…"}`，DELETE 无请求体。`202` 表示变更已排队，`200` 表示已是目标状态。轮询浮动 IP 详情确认 |
| `DELETE P/floating-ips/{id}` | 就绪且已解绑时释放地址，`204`。正在使用或等待处理时返回 `409` |

安全组规则允许 `ingress`、`egress` 和 `any`、`tcp`、`udp`、`icmp` 的组合。`remote_cidr` 为规范的 IPv4 网络前缀，省略表示任何远端。TCP/UDP 可省略端口限制，或同时给出 1–65535 范围内的两端（含边界）。绑定多个组时合并允许规则。绑定空规则组会阻止普通的新连接，并保留必要的 ARP、DHCP 等流量。移除所有组会解除组级过滤。

每台就绪的 OVN 虚拟机至多绑定一个项目浮动 IP。已分配但未绑定的地址仍计入项目 `used.floating_ips`。分配遇到配额、地址池余量或路由器上联预留限制时返回 `409`。每个网络首次绑定需要一个额外的上联地址。最后一次解绑完成后收回。部署参数 `OPENKVM_ROUTER_UPLINK_RESERVE` 控制为上联保留的空闲地址数，默认 1。

小地址池部署可按实际租户数调整项目限额。若上联预留数达到池中剩余可用地址数，新浮动 IP 分配将返回 `409`，首次绑定仍可使用上联预留。

## 网关、告警和 Webhook

这些接口仅管理员可访问。活动网关按租户网络查询。同一时刻不同网络可有不同归属。

| 方法与路径 | 请求与成功响应 |
| --- | --- |
| `GET /v1/gateways` | `200` 对象。`gateways[]` 含 `chassis`、`priority`、`interface_state`、`upstream_state`、`health`、`stale` 及采样时间。`networks[]` 含 `project_id`、`network_id`、`state`，已观测活动节点时含 `active_chassis`。`ownership_monitor` 是南向订阅状态 |
| `GET /v1/gateways/alerts` | `200` 未恢复的告警数组，查看 `fault_since`、`fault_reason`、`checked_at` 和 `stale` |
| `GET /v1/gateways/events` | `200` 事件数组，含 `id`、`observed_at`、`type`、`severity`、`reason`，按事件可含网络、原节点和新节点 |
| `GET /v1/gateways/webhook`、`PUT /v1/gateways/webhook` | `200` 返回配置，未配置为 `{}`。PUT 传 `{"url":"https://alerts.example.com/openkvm"}`，每个控制端一个接收地址 |
| `DELETE /v1/gateways/webhook` | 停用通知，`204`。替换或删除地址会取消原地址尚在排队的任务 |
| `GET /v1/gateways/webhook/deliveries`、`GET /v1/gateways/webhook/deliveries/{event_id}` | `200` 投递数组或单条记录，含 `event_id`、`endpoint_id`、`state`、`attempts`。每次尝试记录 `started_at`、`result`，有响应时记录 `http_status` |
| `POST /v1/gateways/webhook/deliveries/{event_id}/actions/retry` | 无请求体。在原接收地址仍有效时，可为耗尽自动尝试的记录追加一次尝试。已排队或发送中也返回 `202` 和现有记录。已成功、已取消或接收地址已更换时返回 `409` |

事件和投递列表都按 ID 降序排列，编号可能有间隔。`limit` 默认 50，范围 1–200。下一页的 `before` 直接取上一页最后一条记录的 `id`（事件）或 `event_id`（投递），该记录会被排除。例如 `GET /v1/gateways/events?limit=50&before=180`。时间为 UTC。网关事件的 `observed_at` 保留原始纳秒精度，迁移后重试同一投递时仍使用原事件时间和幂等键。南向订阅中断期间缺失的中间切换无法重建。

接收端收到 JSON 格式的 HTTP POST，正文为对应网关事件。`X-OpenKVM-Event` 是 `gateway_fault`、`gateway_recovered`、`failover`、`failback` 或 `gateway_changed`。`Idempotency-Key` 为 `<endpoint_id>/<event_id>`。接收端应按此键去重。发送超时 8 秒，以 HTTP 2xx 确认。失败后的五次退避为 5 秒、30 秒、2 分钟、10 分钟、30 分钟。投递记录可能为 `pending`、`sending`、`retrying`、`delivered`、`failed` 或 `cancelled`。

[部署与操作示例](../README.md) · [开发文档](development.md)
