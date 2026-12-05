# OpenKVM 开发指南

OpenKVM 使用单个 Go 控制端管理一个或多个 Linux x86-64 KVM 节点。控制端拥有元数据和任务状态，libvirt 保存虚拟机的实际定义与电源状态，OVN 保存跨宿主机网络配置和端口绑定。运行中的服务直接调用这些组件。对接 HTTP 客户端时请参阅 [API 文档](api.md)。

## 本地开发环境

在 `service/` 目录使用 Go 1.27 执行下列命令。常规 Go 测试使用临时目录和模拟宿主机命令，在 Windows 上也可运行。

```sh
go build ./...
go test -count=1 -shuffle=on ./...
go vet ./...
gofmt -l .
```

在 Linux amd64 宿主机上运行服务需要可用的 KVM、libvirt、`virsh`、`qemu-img` 和 `genisoimage`。控制端为每台新虚拟机生成卷标为 `cidata` 的只读 NoCloud 种子盘，包含实例 ID 和主机名。若请求带有 SSH 公钥，控制端同时写入 CirrOS 读取的 JSON 元数据和 cloud-init 读取的 `user-data`。构建入口为 `go build -o openkvm ./cmd/openkvm`。开发实例可使用独立的 `OPENKVM_DATA_DIR` 和回环监听地址，管理凭据通过 JSON 的 `admin_username` 和 `admin_password` 配置，默认均为 `admin`。启动后访问 `GET /healthz` 检查 HTTP 服务，再用管理员身份查询 `GET /v1/nodes` 验证 libvirt 连接和资源采样。[部署和首次登录示例](operations.md#在-linux-上运行)

从系统盘快照新建实例时，worker 按镜像的 `source_server_id` 识别快照。控制端先创建临时 qcow2 写层，再使用 `virt-customize --no-network` 在写层中清理标准 SSH 授权文件。清理成功后才发布系统盘、挂上 NoCloud 种子盘并启动。清理失败时可按实例创建失败流程重试。运行此功能需要可启动 libguestfs appliance 的内核，Compose 的 API 镜像已包含该内核和工具。

两个服务入口共用 `internal/daemon.Main`。调试时可运行 `go run ./cmd/openkvm -c ./openkvm.json`。`internal/daemon/config_file.go` 解析文件，`config.go` 合并环境变量并校验，`serve` 将最终值传给存储和宿主机驱动。新增启动选项时，请同时覆盖文件显式取值和省略该字段的回归用例。[配置文件字段及优先级](operations.md#使用后端配置文件)

| 配置 | 对开发环境的影响 |
| --- | --- |
| `OPENKVM_DATABASE_URL` | 设置后通过 PostgreSQL 18 关系表读写元数据，初始化与升级使用 `service/init.sql`。[部署与测试命令](postgresql.md) |
| `OPENKVM_DATA_DIR` | 默认 `/var/lib/openkvm`。bbolt 模式下控制端独占 `openkvm.db`，多节点通过相同绝对路径挂载 `objects/`。qcow2 的原始镜像引用依赖这个路径。 |
| `OPENKVM_LISTEN`、`OPENKVM_TLS_CERT`、`OPENKVM_TLS_KEY` | 默认监听 `127.0.0.1:8080`。直接在非回环地址监听需要同时配置证书和私钥。 |
| `OPENKVM_OVN_NB_DB`、`OPENKVM_OVN_SB_DB` | 北向连接用于写入逻辑交换机、端口、安全组和 NAT。配置北向连接后，新项目网络默认使用 OVN。南向连接用于观察各路由器端口的活动网关，可从 `OVN_SB_DB` 或本机默认套接字取值。 |
| `OPENKVM_FLOATING_POOL`、`OPENKVM_EXTERNAL_GATEWAY`、`OPENKVM_EXTERNAL_PHYSNET`、`OPENKVM_GATEWAY_CHASSIS` | 启用浮动 IPv4 时一起配置分配网段、上游 IPv4/前缀、物理网络名及有序网关 system-id 列表。 |
| `OPENKVM_ROUTER_UPLINK_RESERVE` | 浮动 IP 分配后须留给新路由器上联的最少可用地址数，默认 1。设置时需要已配置的浮动 IP 池和正整数。 |
| `OPENKVM_GATEWAY_UPLINKS` | 可选的 JSON 数组。为每个网关配置 `chassis`、`interface` 及远程探测使用的 `ssh_host`。 |

## 从请求到宿主机

| 包 | 阅读入口 | 职责 |
| --- | --- | --- |
| `service/cmd/openkvm`、`service/internal/daemon` | [服务启动](../service/internal/daemon/server.go) | 校验运行环境，打开数据库、组装驱动、启动 HTTP 和后台任务，处理退出。 |
| `service/internal/controlplane` | [路由表](../service/internal/controlplane/routes.go) | 解析请求，校验管理员或项目权限，安排预检，写入待执行操作。 |
| `service/internal/domain` | [资源规则](../service/internal/domain/resources.go)、[调度与容量](../service/internal/domain/nodes.go) | 定义资源、状态、依赖、配额、IP 分配和选址规则。可直接构造 `State` 做单元测试。 |
| `service/internal/store` | [元数据事务](../service/internal/store/bolt.go) | 在 bbolt 的 `v1/state` 中存储用户、项目、节点和资源。网关事件、探测和 Webhook 投递使用单独的 bucket。PostgreSQL 适配器在同一快照中加载领域状态、计算变动行并按依赖顺序写入关系表。两种后端共用网关和投递状态机。 |
| `service/internal/worker` | [任务循环](../service/internal/worker/worker.go)、[迁移状态机](../service/internal/worker/migration.go) | 重读持久化任务，执行宿主机操作，验证结果并写回状态。 |
| `service/internal/libvirt` | [命令驱动](../service/internal/libvirt/driver.go)、[网络端口](../service/internal/libvirt/ovn.go) | 生成 XML、调用 libvirt、操作磁盘和 OVN。测试可注入 `Runner` 替换命令执行器。 |
| `service/internal/webhook` | [通知调度](../service/internal/webhook/dispatcher.go) | 领取到期投递，调用 HTTP 端点，记录本次结果并安排重试。 |

以创建虚拟机为例，处理器先验证项目权限和镜像、网络、卷的归属，再在事务外获取节点与共享磁盘采样。写事务内重新检查成员资格、依赖、容量和配额，选定节点、预留资源并保存 `pending/create`。提交成功后返回 HTTP 202 并唤醒 worker。worker 按已保存的 `node_id` 创建本地网络副本、OVN 端口和虚拟机，最后写入 `ready` 或 `error`。并发请求在写事务中能看到此前已提交的预留。新客户端应保存创建响应中的 ID，重复创建请求会分配新的 ID。[创建处理器](../service/internal/controlplane/resources.go)

## 状态、并发和恢复

- **事务边界**。资源的 `status` 和 `operation` 共同描述待完成的动作。写事务中的任何校验返回错误都会撤销本次修改。将慢速预检和通常的 libvirt、SSH、OVN 调用放在元数据事务外。使用采样作出最终决定时，在写事务中再次读取当前状态。[存储实现](../service/internal/store/bolt.go)
- **任务队列**。普通资源、迁移、快照各自扫描 `pending` 记录，收到唤醒信号或到达下一次十秒扫描时执行。普通宿主机变更与相应 API 使用 `hostMu` 协调。迁移有独立执行循环，快照有独立的单消费者队列。进程重启后待办记录仍在，下次扫描可以继续。一般资源进入 `error` 后，可在处理宿主机故障后通过对应的 `actions/retry` 再次执行。[任务执行与提交](../service/internal/worker/worker.go)
- **磁盘和镜像**。镜像上传从 `awaiting_upload` 进入 `uploading`，写入 `.part`、校验大小并计算 SHA-256，完成后原子改名并发布。启动恢复会清理未完成上传，镜像可重新上传。通过 `qemu-img` 生成的磁盘和快照先写临时文件，成功后改名。[上传逻辑](../service/internal/controlplane/images.go) · [磁盘操作](../service/internal/libvirt/disks.go)
- **网关与通知**。探测结果记录链路健康，南向订阅记录实际网关归属。故障、恢复和归属变化的事件与相应 Webhook 投递在同一事务登记。HTTP 发送在事务外执行，未确认结果可以重试。接收端可用 `Idempotency-Key` 去重，运维可按事件 ID 关联投递记录。[事件存储](../service/internal/store/gateways.go) · [投递存储](../service/internal/store/webhooks.go)

## 计算和网络变更的六项约束

| 操作 | 实现约束与故障恢复 |
| --- | --- |
| 删除虚拟机 | 域名 `openkvm-<UUID>` 与 libvirt UUID 必须指向同一个域。预期名称消失时还要查询 UUID。销毁和取消定义使用已核对的 UUID，确认域消失后才释放端口、系统盘和种子盘。名称冲突或查询失败保留资源记录，便于解决冲突后重试。[域身份检查](../service/internal/libvirt/migration.go) · [删除流程](../service/internal/libvirt/driver.go) |
| 修正网关配置漂移 | 启用上联检查后，连续两次采样确认故障或恢复。有健康首选且本轮探测成功时，读取北向 HA 组实际引用的成员 UUID，再比对节点名称和优先级。发生偏差时修正候选组。全部上联不可用时保留现有组。浮动地址、NAT、租户安全组和当前活动网关观察各自保留。[网关检查](../service/internal/libvirt/uplink.go) |
| 迁移到指定节点 | OVN 迁移在受理时及宿主机执行前核对所有已注册节点的 system-id，包括已禁用调度的节点。目标必须唯一、可用，且与源节点不同。无法完成身份采样时暂停受理。开始迁移前若条件变化，结束该次尝试并保留源归属。传输阶段先持久化，随后根据两端 libvirt 状态和端口绑定确认提交或回滚。归属不明时保留双端预留。[节点采样](../service/internal/libvirt/inventory.go) · [迁移状态机](../service/internal/worker/migration.go) |
| 离线快照 | 源虚拟机关机后才能受理，转换期间持久化镜像对源 VM 的引用，禁止启动、删除或迁移源。单消费者限制同时进行的快照转换数量，普通任务可继续处理其他 VM。删除待完成快照返回 202。`cancel_snapshot` 由同一队列处理，清理输出后再释放源引用。[资源引用](../service/internal/domain/resources.go) · [并发回归](../service/internal/controlplane/snapshot_concurrency_test.go) |
| 退役远端节点 | 先排除驻留 VM、迁入任务、快照和未完成的网络操作，再禁用调度。逐一核实宿主机 UUID、网络 UUID、名称和连接数，移除本地 libvirt 网络副本。每个成功结果单独持久化，失败后可重复 DELETE。保留项目网络、共享 OVN 交换机和其他节点副本。兼容旧数据时，缺失的 `network_nodes` 沿用原归属，显式 `[]` 表示已无副本，下次部署按需重建。[退役流程](../service/internal/controlplane/retirement.go) · [本地副本清理](../service/internal/libvirt/network_replica.go) |
| 分配浮动 IPv4 | 在分配事务中核对项目 `floating_ips` 配额、公网地址占用和路由器上联预留。未绑定地址也计入用量，释放后归还。默认项目配额为 16。升级旧数据库时，缺失的限额取 16 与该项目已分配数量的较大值，显式零限额保留。首次绑定网络可以使用上联预留地址。[地址分配](../service/internal/domain/floating_ips.go) · [旧数据升级](../service/internal/store/bolt.go) |

网关上联每轮探测结束后间隔 5 秒。另一个后台任务每 30 秒从元数据枚举已占用上联地址的网络，核对现存路由器端口的 HA 组引用和静态 chassis 配置。北向库恢复旧配置或健康组以新 UUID 重建后，此任务会把端口重新关联到当前组，保留 NAT 行与安全组。配置一致时只读。路由器的创建和撤销仍由浮动 IP 绑定任务处理。[端口检查](../service/internal/libvirt/floating_ips.go) · [周期任务](../service/internal/worker/gateways.go)

## 开发与验证

扩展资源操作时，从路由和领域规则确定所需权限、可接受的状态及被引用资源。定义持久化的操作名和恢复条件，分别覆盖“事务已提交但命令未执行”和“命令已成功但结果未提交”两个中断点。驱动完成后再清除操作或释放预留，提交前确认该记录仍对应本次操作。新增序列化字段时，用上一版数据测试缺失字段、显式零值和数据库重开后的行为，并同步更新 [API 文档](api.md)。

| 要验证的行为 | 测试入口 |
| --- | --- |
| UUID 冲突、迁移执行前目标身份改变、归属恢复 | [迁移与删除测试](../service/internal/controlplane/migrations_test.go) |
| 网关成员回退、优先级改变和健康探测 | [上联测试](../service/internal/libvirt/uplink_test.go) |
| 大快照期间跨项目操作、转换中删除快照、源 VM 保护 | [快照并发测试](../service/internal/controlplane/snapshot_concurrency_test.go) |
| 部分退役后重启、并发创建与启用节点、无副本网络重建 | [节点退役测试](../service/internal/controlplane/retirement_test.go) |
| 项目独立配额、并发地址分配、路由器预留、旧数据库升级 | [浮动 IP 接口测试](../service/internal/controlplane/floating_ips_test.go) · [地址池测试](../service/internal/domain/floating_ips_test.go) · [存储兼容测试](../service/internal/store/bolt_test.go) |

Go 测试使用真实 HTTP 处理器，默认使用临时 bbolt。设置 `OPENKVM_TEST_POSTGRES_URL` 后，同一套控制面用例会使用独立 PostgreSQL 测试库，并验证离线导入期间的事务回滚和源文件完整性。宿主机命令级测试可模拟 SSH 离线、名称冲突或外部系统恢复旧配置。调试异步失败时，先用资源详情的 `id`、`operation` 和迁移的 `migration.id` 关联控制端日志，再查看归属节点的域和逻辑端口状态。在支持 race detector 且具备 C 工具链的开发环境中，可另外执行 `go test -race ./...` 检查并发修改。

验证 OVN 流表需要 Linux、OVS 和 OVN 工具。下列第一条使用独立的临时 OVN 数据库与 `ovn-trace`。第二条还需要 root、网络命名空间、Geneve、iproute2、ping、curl、Python 3 和带 udhcpc/httpd 的 busybox，以真实流量验证网关接管、浮动 IP 与安全组。[OVN 集成测试](../service/internal/libvirt/ovn_integration_linux_test.go)

```sh
OPENKVM_TEST_OVN=1 go test -count=1 -v -run '^TestOVNLogicalFlows$' ./internal/libvirt
sudo env OPENKVM_TEST_OVN=1 OPENKVM_TEST_OVN_DATAPLANE=1 go test -count=1 -v -run '^TestOVNLogicalFlows$' ./internal/libvirt
```

真实 KVM 验收需要在运行中的测试集群上提供可启动的 raw 镜像及管理员令牌。脚本创建临时项目并在退出时清理资源。两台节点共享存储且满足迁移条件时，可启用热迁出、关机迁回和 IP/MAC 校验。[验收脚本](../service/scripts/smoke.sh)

```sh
OPENKVM_TOKEN="$TOKEN" bash scripts/smoke.sh ./boot.raw
OPENKVM_TOKEN="$TOKEN" OPENKVM_SMOKE_MIGRATION=1 bash scripts/smoke.sh ./boot.raw
```

12 月 4 日早期双节点实验的原始抓包、请求日志、探针及统计脚本保存在 Windows 证据包中。后续复测重新搭建了独立的双节点环境，保留位置和当前测量结果见验收记录。[早期归档](acceptance/2026-12-04-udp-recovery.md) · [当前实验台](acceptance/2026-12-04-source-handover.md)

生产驱动从 `virsh event` 的标准输出按完整行读取通知。命中源域的迁移暂停事件后，立即关闭预连接 nft 命令的输入以提交更新，随后回收监听进程。Linux 回归覆盖已输出通知但尚未退出的客户端，以及缺少换行的截断输出。设置 `OPENKVM_OVN_MIGRATION_MULTIFD=true` 可在支持 MultiFD 的节点上复测双通道内存传输。排查回执乱序时，以来宾写入的读取次序分别核对目标 TAP、网关外网口及外部应用。[逐包定位与上下版对照](acceptance/2026-12-04-udp-cutover.md)

worker 先预检目标节点并持久化 `migration.udp_guard`，再安装目标 TAP 的 nftables 表并发布双端绑定。默认由源域的 `Suspended Migrated` 事件通知预连接的目标 nft 进程，将 TAP ifindex 加入就绪集合。目标端的来宾 RARP 同样可以放行。

启用 `OPENKVM_OVN_UDP_RECOVERY` 后，worker 在准备 IFB 前持久化 `migration.udp_recovery`。源端还订阅同一 UUID 的 QEMU MIGRATION 事件，只在当前订阅依次观察到 `active` 和 `pre-switchover` 时触发提前通知。该通知和 libvirt 暂停通知共用一次写入。目标 helper 预开 netfilter netlink 套接字，收到完整指令后向专属表提交就绪元素，写入失败时回退到 nft。源端以 8 MiB/s 作为最终切换带宽估计，供 QEMU 判断剩余待传内存。

生命周期订阅会跳过其他事件，直到读到本域完整的迁移暂停通知。安装可选的 `source-watch` 后，源端先核对 QEMU 版本、PID、UUID、唯一 TAP、vhost-net 文件描述符以及 OVN 接口归属。TAP 上的经典 BPF 只匹配发往来宾的 IPv4 UDP，每次匹配最多复制一个字节。收到匹配后才加载 tracepoint。QEMU 10.2.1 的源预复制线程在暂停 vCPU 后依次解绑 RX 和 TX，只有 RX 调用成功才会继续解绑 TX。内核观察程序按 PID 命名空间、进程、线程、文件描述符和队列号匹配这两个调用，随后向控制端返回迁移及虚拟机 UUID。最先命中的通知路径记录在控制端日志的 `trigger` 字段。观察进程退出时内核释放本次私有的 tracepoint 和 BPF 映射。[QEMU 预复制](https://github.com/qemu/qemu/blob/v10.2.1/migration/migration.c) · [QEMU vhost 队列解绑](https://github.com/qemu/qemu/blob/v10.2.1/hw/net/vhost_net.c)

目标 helper 核对 TAP 的 OVN iface-id 后安装 TC BPF，使用私有 IFB 的 fq 调度恢复期 UDP。首包立即发送，突发的第二包最早在首包后 4 ms 发出，后续间隔目标为 0.8 ms，单包新增排队预算上限为 8 ms。已有 TAP ingress 或 clsact 时跳过安装并记录告警。传输返回后取消订阅及附加操作，等待退出，再核验归属和转发。提交和回滚均按数据库内的标志撤销队列及临时表。清理失败时保留两端预留并重试，包括重启后已关闭优化开关的情况。部署此次调整需要更新每个候选节点上的 BPF 对象。[逐包对照与 HTTP 排查](acceptance/2026-12-04-http-replay.md)
