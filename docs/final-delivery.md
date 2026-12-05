# OpenKVM 最终交付与验收清单

2026-12-05 已完成目标服务器的单节点部署前集中验收，包括 Linux 与 PostgreSQL 18.7 回归、权限与镜像传输、真实 KVM 电源和卷操作、UUID 删除保护以及控制端重启持久性。目标服务器当前运行 Web、API、PostgreSQL 三服务，本轮测试资源已清理。本页其余部分记录 2026-12-04 的交付基线，历史 WSL 测试环境已按要求关闭。[目标服务器最终验收与复核范围](acceptance/2026-12-05-server-release.md)

**交付日期：2026-12-04。** 当前可交付独立的 Go 控制端、React 管理台，以及 PostgreSQL 18、API、Nginx 三服务的 Compose 部署。单节点 KVM 管理与快照克隆已在保留环境通过。冷热迁移已有同机双隔离节点的真实来宾和流量证据；新版管理台的双节点全流程、生产双物理机的兼容性与故障表现仍待复核。

## 安装与接手

| 场景 | 入口与条件 |
| --- | --- |
| 新装 | 在 Linux amd64 宿主机准备 KVM、libvirt 和可供 QEMU 访问的磁盘目录；进入 `deploy/` 配置 `.env` 后启动 Compose。默认管理台为 `127.0.0.1:8088`，API 为 `127.0.0.1:8080`。[部署步骤与权限检查](../deploy/README.md#首次启动) |
| 源码与接口 | `service/` 是 Go 模块根目录，`web/` 是管理台。当前提供单活动控制端、自有项目级 REST API、libvirt/KVM 计算和可选 OVN 网络。OpenStack 原生 API 兼容、控制端高可用、对象存储、编排和计量未纳入本次交付。[能力范围](../README.md#主要功能) · [API](api.md) · [开发指南](development.md) |
| 存储升级 | 独立运行时可选 bbolt，Compose 使用 PostgreSQL 18。升级或导入前停写并备份数据库和磁盘；使用 `service/init.sql` 或 `openkvm-migrate` 按对应流程操作。`objects/` 需另行备份，所有计算节点使用相同绝对路径。[存储部署、导入和回退](postgresql.md) |
| 复用本机环境 | 主 Compose 项目为 `openkvm-compose-check-eawt2qe`，管理台为 `http://127.0.0.1:49455`，使用 PostgreSQL 和单节点 NAT。独立 OVN 管理台为 `http://127.0.0.1:54687`，有单独的控制端和数据。早期双节点迁移实验已按当时要求释放。最新的源网卡交接复测另有保留的双节点实验台。[新实验台](acceptance/2026-12-04-source-handover.md)[环境、资源与证据位置](acceptance/2026-12-04-web-release.md#保留的环境和证据) |

## 已通过的验收

| 能力 | 实测环境与通过条件 |
| --- | --- |
| 身份、权限与项目隔离 | 真实浏览器完成管理员和成员登录、切换项目、注销、已撤销会话的 401 处理；成员受限接口分别返回 403 或 404。旧项目列表延迟抵达后，当前项目内容仍正确；超配额请求返回 409 并显示原因。[管理台验收](acceptance/2026-12-04-web-release.md#本次补验) |
| VM 生命周期与删除保护 | 在真实 KVM 上创建、启动、ACPI 关机并删除来宾，核对了域、系统盘、种子盘和保留卷。另以同名异 UUID、域改名重试验证删除保护，身份冲突期间原域和磁盘受到保护。[单机生命周期](../deploy/README.md#2026-12-04-本机-api-验收) · [UUID 删除保护](acceptance/2026-12-03-kvm.md#uuid-删除保护) |
| 镜像、卷及快照 | 112 MiB raw 上传中断后以原 ID 重传，整镜像下载 SHA-256 与源文件相同，Range 读取通过。关机挂卷、SSH 读回原有标记和卸卷通过；关机系统盘快照可克隆启动。CirrOS 已覆盖注入新公钥、无公钥和旧克隆授权修复及重启复测。[存储与快照实测](../deploy/README.md) · [上传与下载](acceptance/2026-12-04-web-release.md#本次补验) |
| 管理台发布 | 从现有快照创建 `cirros-web-release-keyless` 时，实际 POST JSON 省略 `ssh_public_key`。来宾启动后源私钥登录 `cirros` 和 `root` 均被拒绝。桌面及手机视口各 7 组发布前后截图、可见控件尺寸和位置一致。[原始请求与画面对照](acceptance/2026-12-04-web-release.md) |
| 调度、迁移与跨项目网络 | 同一物理机上的两个隔离 KVM 节点使用独立 libvirt、OVN chassis 及共享 NFS。已验证注册与归属、热迁后相同 boot ID、冷迁后保持关机、失败回滚。迁移后固定 IP/MAC、浮动 IP 以及安全组的允许和拒绝流量均已实测。[双节点 KVM 验收](acceptance/2026-12-03-kvm.md) |
| 安全组、网关与通知 | 独立 OVN 管理台创建并替换规则，回读北向 ACL，分配浮动 IP。在隔离 Linux 网络命名空间以真实流量验证浮动地址转换、租户隔离、上联断开和上游不可达时切换、恢复回切、事件原因及 Webhook 接收。失败重试与重启恢复另有存储及 HTTP 回归覆盖。[OVN 验收](acceptance/2026-12-04-web-release.md#本次补验) · [Webhook 回归](../service/internal/controlplane/webhooks_test.go) |
| PostgreSQL 与兼容性 | PostgreSQL 18.7 的独立测试库执行当前 `init.sql`，覆盖控制面读写、bbolt 离线导入、失败回滚及数据库会话锁。保留业务库实读 schema 版本为 2。[PostgreSQL 测试与运行方法](postgresql.md#运行-postgresql-集成测试) |

## 本次收尾核验及修正

- **接口与构建**。展开 Go 路由表后核对了 48 个方法与路径模板，均可在 API 文档找到；另核对前端端点封装、通用资源分派、二进制上传与空响应处理。Go 1.27.4 的依赖校验、构建、vet、默认存储全包测试通过；管理台 16 项测试、TypeScript 检查及 Vite 生产构建通过。[路由](../service/internal/controlplane/routes.go) · [前端调用](../web/src/api/endpoints.ts) · [接口约定](api.md)
- **Web 镜像**。原 Docker 构建会将工作区的 `web/node_modules` 复制到 Linux 构建目录，已在旧构建阶段读到 Windows 的 `vite.cmd`。收紧构建上下文后重新构建，确认该本地文件已被排除，镜像内安装的 Vite 可执行，最终 JS 和 CSS 与运行中的管理台逐字节一致。[构建上下文](../deploy/Dockerfile.dockerignore)
- **OVN 配置**。修复了 Compose OVN 覆盖文件遗漏 `OPENKVM_OVN_UDP_RECOVERY` 的问题。已渲染基础、SSH、OVN 和 SSH+OVN 四种组合；OVN 组合中默认值为 `false`，显式配置 `true` 后传入 API。启用时需按部署说明准备节点 helper、BPF 对象及权限。本次验证了配置传递，实测迁移指标取自既有双节点记录。[OVN 覆盖文件](../deploy/compose.ovn.yaml) · [部署前提](../deploy/README.md#远程节点和-ovn)
- **对照运行版本**。以独立标签重新构建 API 与 Web 镜像。在本次收尾核验时，Linux 控制端、迁移 CLI 与运行中 API 容器内对应文件的 SHA-256 分别为 `840139f8f17cb3613415520b7f54bb803decd19c4c5a55e75fadb4fafa698502`、`a8395256ffc004f8816aa15cab5f2c849e55491932668d1433c9eb90c0aaff7e`。工作区缺少 Git 提交元数据，本次用构建产物和验收归档标识版本。根目录被忽略的 `dist/openkvm-linux-amd64` 是早期迁移实验二进制，部署当前版本请使用 Compose 或从 `service/` 构建。[Dockerfile](../deploy/Dockerfile) · [早期构建记录](acceptance/2026-12-04-http-replay.md#项目完整性与前端交接)
- **复跑与保留状态**。本次从当前源码重编 Linux 测试程序，哈希与保留测试程序一致。复跑 PostgreSQL store 6 项、controlplane 28 项、Linux libvirt 19 项顶层测试均通过，后者启用了私有 OVN 逻辑流测试。上轮数据面实测及浏览器发布证据另行回读，WSL 原始证据清单 83 项、Windows 发布归档内 57 个证据文件均通过校验。主环境三个服务全部健康，libvirt 仍有 7 个域（4 个运行、3 个关机）；主项目所在数据库另有 4 份镜像、2 个网络和 2 个卷。目标克隆 UUID 为 `6f434e94-1cd7-4d07-b8de-a4c9fd243950`，仍在运行。[证据清单与归档](acceptance/2026-12-04-web-release.md#保留的环境和证据)

## 尚需复核的项目

| 环境 | 操作 | 通过判据 |
| --- | --- | --- |
| 两个可调度 KVM/OVN 节点、相同路径的共享存储、外部流量客户端 | 从**新版管理台**绑定浮动 IP，发起热迁，刷新页面跟踪原迁移，在关机后反向冷迁，再启动、解绑并释放专用测试地址。用可控的迁移失败复核页面回滚状态 | 页面跟踪同一迁移 ID，归属、电源状态与两端按 UUID 查询的域一致。热迁 boot ID 连续，冷迁目标保持关机。原 IP、MAC、浮动 IP、双向允许和拒绝流量逐项通过。回滚时源端可用，解绑后外部访问撤销。[已有后端对照](acceptance/2026-12-03-kvm.md) |
| 两台独立物理服务器与实际共享存储 | 按目标 CPU、微码、QEMU/libvirt 版本执行冷热迁，覆盖持续磁盘写入、高脏页率、存储抖动、迁移链路或单宿主机中断 | 记录迁移能否收敛、磁盘数据是否一致；确认唯一运行端和资源归属。不可判定时核对任务保持待处理，恢复连通后检查提交或回滚。[计算与存储复核项](acceptance/2026-12-03-kvm.md#双物理机复核项) |
| 独立物理 NIC、交换机、上游路由与外部客户端 | 在实际 Geneve MTU、多队列和业务负载下，持续发送有序号的 UDP、长连接 TCP 和短 HTTP 请求；执行物理上联故障、备用接管和回切 | 记录 UDP 丢包/重复/乱序及最长停顿、TCP 重连与超时，并与业务可接受时限比较。切换后检查原浮动 IP、安全组正反例、活动网关、带时间和原因的事件以及 Webhook 投递记录。[流量探针与同机基线](acceptance/2026-12-04-http-replay.md) |

## 已知问题与使用影响

- **UDP 热迁仍有入站缺包**。最新同机复测中，修改前两组共丢 10/34,498，加入源网卡接收队列通知后丢 4/36,543。来宾零重复，已发回执零丢失、零乱序。独立出站流的最长间隔从 48.666 ms 增至 118.825 ms，回执流最长进展间隔从 84.864 ms 降至 60.377 ms。[逐包结果及部署范围](acceptance/2026-12-04-source-handover.md)
- **历史 HTTP 超时内部根因未定**。旧轮次的 134 个超时都发生在来宾确认 GET 后，37 个请求早于迁移提交。最新普通来宾六轮 5,126 个短请求零超时，长连接零中断，最长相邻响应间隔 412.196 ms。诊断来宾额外完成 25,840 个预热短请求和 5,134 个迁移短请求，均无超时。旧故障缺少当时的应用和调度样本。[HTTP 抓包与诊断对照](acceptance/2026-12-04-source-handover.md)
- **功能依赖具体拓扑**。保留的主环境只有一个 NAT 节点。在此环境提交 OVN 安全组会返回 503；跨宿主机的固定地址、浮动 IP、网关接管和安全组联调需使用配置了 OVN 的拓扑。网关切换覆盖数据面，控制端与元数据库仍按单活动控制端部署。[网络部署条件](../deploy/README.md#远程节点和-ovn)
- **故障可观测性有边界**。南向订阅中断期间的中间切换无法补全。迁移中两端均运行或不可达时，平台保留预留量并等待复核；处置前应核实共享磁盘实际写入方。Webhook 接收端须按幂等键处理重试。[网关与通知](api.md#网关告警和-webhook) · [迁移恢复](operations.md#虚拟机迁移)
