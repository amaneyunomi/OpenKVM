# OpenKVM 运维指南

推荐用 systemd 在本机部署管理台、API 和 PostgreSQL。下文介绍安装、启动第一台虚拟机、多节点网络和迁移。容器安装步骤见[Compose 部署手册](../deploy/README.md#首次启动)，容器管理台的证书配置见[前端 HTTPS 部署](../deploy/README.md#配置前端-https-证书)。

## systemd 一键部署

在新宿主机的仓库根目录执行 `sudo bash deploy/install-systemd.sh`。需要 Linux amd64、支持硬件虚拟化（Intel VT-x / AMD-V）和 systemd。脚本首先检测 CPU 虚拟化标志与 `/dev/kvm`（不支持 KVM 时直接提示无法部署并退出），然后识别发行版名称、版本号及包管理器（`apt` / `dnf` / `yum` / `zypper` / `pacman` / `apk`）一键安装 KVM/libvirt/QEMU 等组件；若无受支持包管理器或软件源缺失组件，自动下载对应发行版官方预编译二进制包（`.deb` / `.rpm` / `.apk`）解压到 `/opt/openkvm-native/runtime/rootfs` 并在 `/usr/local/bin/` 生成运行封装。全栈模式优先使用 PostgreSQL 18（发行版仓库缺失时在 Debian/Ubuntu 自动添加 PGDG 源；仍不可用时自动回退至内置 bbolt），通过 SHA-256 校验指定版本的 Go 和 Node.js 后从当前源码构建。

- 安装前可运行 `bash deploy/install-systemd.sh --check` 仅检测虚拟化条件与现有 libvirt 状态（不修改系统）。
- 仅需在宿主机或远端计算节点自动检查虚拟化并安装配置 libvirt/QEMU 运行环境时，可运行 `sudo bash deploy/install-systemd.sh --virt-only`。

Web 和 API 默认分别监听 `127.0.0.1:8088` 与 `127.0.0.1:8080`。首次安装可指定空闲端口，例如：

```sh
sudo env OPENKVM_WEB_PORT=18088 OPENKVM_API_PORT=18080 bash deploy/install-systemd.sh
```

远程访问默认端口时，在自己的电脑运行 `ssh -L 8088:127.0.0.1:8088 用户@宿主机`，再打开 `http://127.0.0.1:8088`。初始用户名和密码均为 `admin`。

| 组件 | 位置与管理方法 |
| --- | --- |
| 后端 | `openkvm-api.service`，配置为 `/etc/openkvm-native/openkvm.json`。改配置后执行 `sudo systemctl restart openkvm-api`。 |
| 前端 | Nginx 从 `/opt/openkvm-native/current/web/` 提供静态文件，使用独立站点文件 `/etc/nginx/conf.d/openkvm-native.conf` 将 `/v1/` 和 `/healthz` 转发到 API。 |
| 数据库 | 发行版的 `postgresql@18-main.service`。脚本在该集群创建专用角色和数据库 `openkvm_native`，以数据库所有者执行 `service/init.sql`。数据库连接和随机密码保存在 root 专用的 `/etc/openkvm-native/install.env` 中。 |
| 虚拟机存储 | 镜像、种子盘、系统盘和数据卷位于 `/var/lib/openkvm-native/objects/`。备份时应同时保存数据库、磁盘和配置。 |

检查开机启动状态和服务日志：

```sh
systemctl is-enabled openkvm-api nginx postgresql@18-main
systemctl status openkvm-api nginx postgresql@18-main --no-pager
sudo journalctl -u openkvm-api -b -n 100 --no-pager
```

需要 HTTPS 时，编辑上述 Nginx 站点，将 `listen 127.0.0.1:8088;` 改为实际管理地址与 SSL 端口（如 `listen 127.0.0.1:8443 ssl;`），在同一个 `server` 块中设置 `ssl_certificate` 和 `ssl_certificate_key` 的本机绝对路径。执行 `sudo nginx -t && sudo systemctl reload nginx`，再使用证书对应的域名访问。原生部署使用系统 Nginx；如果宿主机已有站点，新配置也会随该服务一起加载。首装 Nginx 时，发行版可能另外启用监听 80 端口的默认站点。

更新源码后可在维护窗口重跑同一命令。脚本复用首次设置的端口、数据库和凭据，保留已有后端配置及 Nginx 站点文件，切换到新构建并重启 API。旧构建保存在 `/opt/openkvm-native/releases/`。从已有 Compose 或 bbolt 迁入时，先安排停机并迁移元数据和磁盘，步骤见[PostgreSQL 部署与迁移](postgresql.md)。

### 卸载 systemd 部署

在仓库根目录运行：

```sh
sudo bash deploy/uninstall-systemd.sh
```

脚本停止并禁用 `openkvm-api.service`，移除服务文件、前端站点和 `/opt/openkvm-native` 下的构建版本。站点配置另存于 `/etc/openkvm-native/nginx-site.saved`。数据库、管理员凭据、磁盘和构建缓存均保留，虚拟机继续由 libvirt 管理。再次运行 `sudo bash deploy/install-systemd.sh` 可恢复原站点和管理台。

**永久删除本次原生部署的数据**时，先备份数据库、配置和磁盘，通过管理台或 API 删除实例、卷、快照、网络等托管资源。如果已执行默认卸载，可先重装以使用管理台清理资源。核对 `/var/lib/openkvm-native` 下的剩余文件，移走需保留的磁盘并卸载共享存储。目录树为空或仅含空目录时可执行：

```sh
sudo bash deploy/uninstall-systemd.sh --purge
```

`--purge` 删除本机 PostgreSQL 18/main 中的 `openkvm_native` 数据库和同名角色、原生部署生成的配置、空存储目录及安装器下载的 Go 和 Node.js 压缩包。检测到托管资源或磁盘文件时，脚本会退出并提示处理。两种卸载方式都保留系统 Nginx、PostgreSQL 集群、libvirt、APT 软件包及软件源，其他站点与数据库可以继续使用。

## 在 Linux 上运行

需要支持硬件虚拟化的 x86-64 Linux 主机、可用的 `/dev/kvm`、Go 1.27 及本机 libvirt。虚拟机配置采用传统 BIOS 和 virtio，启动盘需支持这种启动方式。以下命令以 Ubuntu 为例。

```bash
sudo apt-get install qemu-kvm qemu-utils libvirt-daemon-system libvirt-clients genisoimage guestfs-tools jq curl
sudo virsh -c qemu:///system nodeinfo
sudo virsh -c qemu:///system nwfilter-list
sudo virt-host-validate qemu
go -C service build -o ../openkvm ./cmd/openkvm
sudo install -m 0755 openkvm /usr/local/bin/openkvm
sudo install -d -m 0711 /var/lib/openkvm /var/lib/openkvm/objects
sudo /usr/local/bin/openkvm
```

首次启动默认创建管理账号 `admin`，密码为 `admin`，并创建 `default` 项目。libvirt 需要内置的 `clean-traffic` 网络过滤器和可工作的 NAT、DHCP；QEMU 进程要能遍历数据目录。使用 SELinux 或自定义 AppArmor 策略时，需要为磁盘目录配置与本机 libvirt 存储目录一致的访问权限。网络分配使用 `10.96.0.0/12`，部署时应确认该段与现有网络的路由规划相容。

### 使用后端配置文件

直接运行后端时，默认读取 `/etc/openkvm/openkvm.json`。如果文件不存在，程序会创建父目录，以 `0600` 权限写入默认配置，并在同一次启动中读取它。`-c` 可以指定其他路径，缺失的文件也会自动生成。已有文件会按原样读取，格式错误时启动会报告错误。

生成文件默认包含 `admin_username` 和 `admin_password`，值均为 `admin`。如果部署已通过环境变量设置了管理员凭据，生成文件会省略这两个字段，继续从环境读取。其他字段可按需添加，例如 `listen`、`data_dir` 和 `database_url`。[完整 JSON 示例](../deploy/openkvm.example.json)

以下命令适用于希望在首次启动前指定 PostgreSQL 的部署。示例连接 Compose 的 PostgreSQL 18 Unix 套接字。独立部署时可填写已执行 `service/init.sql` 的数据库连接串，或将 `database_url` 设为 `""` 使用 bbolt。[PostgreSQL 迁移指南](postgresql.md)

```sh
sudo install -d /etc/openkvm
sudo install -m 0600 deploy/openkvm.example.json /etc/openkvm/openkvm.json
sudoedit /etc/openkvm/openkvm.json
sudo /usr/local/bin/openkvm -c /etc/openkvm/openkvm.json
```

配置按字段取值，优先级为 **JSON 文件 > 环境变量 > 内置默认值**。省略的字段沿用环境变量。文件使用 UTF-8 JSON 对象，修改后重启控制端生效。`data_dir`、`tls_cert` 和 `tls_key` 的相对路径以配置文件所在目录为基准。默认配置中的 `admin_username` 和 `admin_password` 均为 `admin`。编辑这两个字段并重启后端即可更改管理账号。用户名长度为 1–100 字节，密码为 1–1024 字节。配置变更会保留账号 ID 和项目成员关系，并撤销该账号的旧会话。配置值相同时，重启会保留在管理台设置的新密码。

JSON 键名对应下表环境变量去除 `OPENKVM_` 前缀后的小写形式，例如 `tls_cert` 和 `external_gateway`。大多数字段使用字符串，以下字段使用 JSON 原生类型。

| JSON 字段 | 类型和示例 |
| --- | --- |
| `gateway_chassis` | 按优先级排列的字符串数组，如 `["gw-a", "gw-b"]` |
| `gateway_uplinks` | 对象数组，如 `[{"chassis":"gw-a","interface":"eth1"},{"chassis":"gw-b","interface":"eth1","ssh_host":"gw-b"}]`。启用上联检查时为每个候选网关提供一项 |
| `router_uplink_reserve` | 正整数，如 `2` |
| `ovn_migration_multifd`、`ovn_udp_recovery` | 布尔值，均默认为 `false` |

| 环境变量 | 默认值或用途 |
| --- | --- |
| `OPENKVM_DATA_DIR` | `/var/lib/openkvm`，包含 `openkvm.db` 和 `objects/`。保持绝对路径稳定，qcow2 系统盘通过绝对路径引用基础镜像 |
| `OPENKVM_DATABASE_URL` | 设置后使用 PostgreSQL 18。留空使用本地 bbolt。初始化、迁移和回退见 [PostgreSQL 部署指南](postgresql.md) |
| `OPENKVM_LISTEN` | `127.0.0.1:8080` |
| `OPENKVM_OVN_NB_DB` | OVN 北向数据库连接，例如 `unix:/var/run/ovn/ovnnb_db.sock`。配置后新网络默认使用 OVN，留空时默认使用节点本地 NAT |
| `OPENKVM_OVN_SB_DB` | 网关归属观察使用的南向数据库连接。缺省沿用 `OVN_SB_DB`，再缺省使用 `unix:/var/run/ovn/ovnsb_db.sock`。远程部署请设置实际南向地址 |
| `OPENKVM_FLOATING_POOL`、`OPENKVM_EXTERNAL_GATEWAY`、`OPENKVM_EXTERNAL_PHYSNET`、`OPENKVM_GATEWAY_CHASSIS` | 启用浮动 IPv4 时一起设置，分别为分配范围、物理网关地址及前缀长度、OVS 物理网络名和网关节点的 OVN system-id 列表。多个 ID 用逗号分隔，最左侧优先 |
| `OPENKVM_GATEWAY_UPLINKS` | 可选。用 JSON 数组为每个网关配置外网接口和探测位置，启用物理链路与上游 IPv4 健康检查。见下文部署示例 |
| `OPENKVM_ROUTER_UPLINK_RESERVE` | 默认 1。在浮动 IPv4 池中为新路由器上联保留的空闲地址数。设置时须为正整数并已启用地址池 |
| `OPENKVM_CPU_MODEL` | 默认 `host-passthrough`。异构 CPU 多节点集群（如 Zen 4 与 Zen 1 混部）可设为各节点共同支持的基线型号（如 `EPYC` 或 `qemu64`），对应 JSON 字段 `cpu_model`，以支持双向在线热迁移 |
| `OPENKVM_TLS_CERT`、`OPENKVM_TLS_KEY` | 对外监听时同时设置，或在回环地址前部署 TLS 反向代理。代理需要支持流式上传及所需的镜像大小 |
| `OPENKVM_ADMIN_USERNAME` | 默认为 `admin`。显式指定用户名后，启动时应用配置中的管理凭据。旧部署只指定密码时沿用首次初始化行为 |
| `OPENKVM_ADMIN_PASSWORD` | 默认为 `admin`。数据库使用 PBKDF2-HMAC-SHA256 保存密码摘要 |

## 登录和启动第一台虚拟机

在另一个终端执行以下命令。示例在默认项目中使用 RAW 云镜像启动一台虚拟机。也可以直接登记并上传 QCOW2、VHDX 或 VMDK，或通过 Web 管理台使用 ISO 安装系统。上传大小取所选文件的实际字节长度。[格式、noVNC 与系统盘导出](images.md)

```bash
BASE=http://127.0.0.1:8080/v1
read -rsp 'Admin password: ' PW; echo
TOKEN=$(printf '%s' "$PW" | jq -Rs '{name:"admin",password:.}' |
  curl -fsS -H 'Content-Type: application/json' -d @- "$BASE/sessions" | jq -er .token)
unset PW
AUTH=(-H "Authorization: Bearer $TOKEN")
api() { curl -fsS "${AUTH[@]}" -H 'Content-Type: application/json' "$@"; }
P="$BASE/projects/$(api "$BASE/projects" | jq -er '.[] | select(.name=="default") | .id')"

RAW=./boot.raw
SIZE=$(stat -c %s "$RAW")
IMG=$(api -d "$(jq -nc --argjson n "$SIZE" '{name:"linux",spec:{size_bytes:$n}}')" "$P/images" | jq -er .id)
curl -fsS "${AUTH[@]}" -T "$RAW" "$P/images/$IMG/data" | jq '{id,status,sha256}'
NET=$(api -d '{"name":"private"}' "$P/networks" | jq -er .id)
wait_ready() {
  local status
  for ((i=0; i<300; i++)); do
    status=$(api "$1" | jq -er .status) || return 1
    case "$status" in ready) return 0;; error) api "$1"; return 1;; esac
    sleep 1
  done
  return 1
}
if wait_ready "$P/networks/$NET"; then
  VM=$(api -d "$(jq -nc --arg i "$IMG" --arg n "$NET" --arg k "$(cat ~/.ssh/id_ed25519.pub)" \
    --argjson d "$(( (SIZE + 1073741823)/1073741824 + 4 ))" \
    '{name:"vm-01",spec:{image_id:$i,network_id:$n,ssh_public_key:$k,vcpus:2,memory_mib:2048,disk_gib:$d}}')" \
    "$P/servers" | jq -er .id)
  wait_ready "$P/servers/$VM" && api "$P/servers/$VM/runtime"
fi
```

支持 cloud-init 的来宾会读取 NoCloud 种子盘中的公钥。OVN 网络可通过虚拟机详情中的 `port.ipv4` 查询预留地址，在同一网络内用镜像定义的用户登录。NAT 网络可在宿主机上用 `sudo virsh domifaddr "openkvm-$VM" --source lease` 查看租约。来宾 SSH 可用时间取决于系统启动和 cloud-init 处理时间。

## 多宿主机部署和调度

1. 在控制端运行一份 OpenKVM。内置节点 ID 为 `local`，已有虚拟机和网络升级后归属该节点。
2. 将同一份 `$OPENKVM_DATA_DIR/objects` 文件系统（例如 NFS）挂载到所有节点的**相同绝对路径**。控制端要能创建磁盘，远端 QEMU 要能读写虚拟机磁盘。已有实例迁入共享存储时应停机并保留原有文件和路径。`openkvm.db` 由控制端独占。
3. 在远端安装并启动 libvirt/QEMU，配置 KVM、virtio、NAT 和 `clean-traffic` 过滤器。在控制服务的操作系统账号下配置 SSH 公钥及已核对的 `known_hosts`。远端 SSH 用户需有 libvirt 管理权限并能遍历共享目录。可先执行 `virsh -c 'qemu+ssh://operator@compute-b/system?no_tty=1' nodeinfo` 检查连接。
4. 使用管理员令牌注册节点。下例沿用登录示例中的 `BASE` 和 `api` 函数。

```bash
NODE=$(api -X POST "$BASE/nodes" \
  -d '{"name":"compute-b","uri":"qemu+ssh://operator@compute-b/system"}' | jq -er .id)
api "$BASE/nodes" | jq '.[] | {id,name,online,enabled,total,reserved,available,shared_disk_available_gib}'
api "$BASE/nodes/$NODE"
```

注册会检查 x86-64 KVM 能力、物理主机 UUID、资源读数，以及远端能否看到控制端刚创建的共享目录探测文件。URI 可指定 SSH 端口。API 接受主机地址和用户名，认证密钥由控制服务账号的 SSH 配置提供。

创建虚拟机继续使用 `POST P/servers`。响应的 `node_id` 表示选中的节点，可通过 `api "$P/servers/$VM" | jq '{id,node_id,status}'` 查看。调度时会重新探测已启用的节点，排除离线节点和 CPU、内存或共享盘余量不足的候选。优先选择可分配内存最多的节点，其次比较可分配 vCPU，再按节点 ID 排序。选址、资源记录和项目配额在同一事务中提交。容量不足返回 409。

节点视图中的 `total` 为 libvirt 报告的 CPU 和内存，`reserved` 为 OpenKVM 实例的预留量。`available` 同时计入其他 libvirt 来宾的分配量和宿主机内存余量。待创建、关机及等待清理的实例继续占用预留。离线节点显示最近一次探测时间和已预留资源，可用计算容量为零。`shared_disk_available_gib` 为整个共享文件系统的可分配量，已经扣除镜像与稀疏磁盘尚未占用实体块的逻辑预留，节点间共享该数值。

使用节点本地 NAT 的网络在各节点独立提供 DHCP 和出口。同一项目中需要跨宿主机互通的来宾应连接同一个 OVN 网络。

```bash
# 维护期间暂停新调度，已有 VM 仍可启停、挂卷及删除
api -X PATCH "$BASE/nodes/$NODE" -d '{"enabled":false}'
api -X PATCH "$BASE/nodes/$NODE" -d '{"enabled":true}'
# 迁走该节点上的 VM 后注销。控制端会逐一清理闲置的本地网络副本
api -X DELETE "$BASE/nodes/$NODE"
```

节点离线后，既有虚拟机继续保留原节点归属。恢复连接后可通过资源的 `actions/retry` 重试失败任务。暂停调度和注销节点均不会迁移虚拟机。

## 跨宿主机项目网络

在控制端安装 `ovn-central` 和 `ovn-common`，运行北向库、南向库和 `ovn-northd`。各计算节点安装 `openvswitch-switch` 和 `ovn-host`，运行 `ovs-vswitchd` 和 `ovn-controller`。使用支持多 chassis 同时绑定的 OVN 版本，数据平面测试使用 OVN 26.03 和 OVS 3.7。所有节点接入同一个南向库。Geneve 隧道端点之间须双向开放 UDP 6081，底层路径 MTU 建议至少 1500，来宾 MTU 为 1400。

运行 OVN 热迁移的计算节点还需要 `ip` 和 `nft`。迁移账户须能在目标节点检查接口，并管理本次迁移专属的 nftables netdev 表。内核及 nft 用户态工具需支持向尚未创建的 TAP 注册 ingress / egress 钩子、动态集合以及幂等的 `destroy table`。实测组合为 Linux 6.18、nftables 1.1.6。远端节点通过 SSH 执行这些操作。

以下为专用管理网中的双节点示例。控制端管理地址为 `192.0.2.10`，两台计算节点隧道地址分别为 `192.0.2.11` 和 `192.0.2.12`。替换为部署环境的地址。TCP 示例要求南向库的访问权限在管理网中仅授予可信计算节点；使用 TLS 的部署应改用已配置证书的南向端点。

```bash
# 在新的专用 OVN 控制端执行，启动服务后把环境变量写入 OpenKVM 服务环境并重启 OpenKVM
sudo apt-get install ovn-central ovn-common
sudo systemctl enable --now ovn-central
sudo ovn-sbctl set-connection ptcp:6642:192.0.2.10
export OPENKVM_OVN_NB_DB=unix:/var/run/ovn/ovnnb_db.sock
ovn-nbctl --db="$OPENKVM_OVN_NB_DB" show  # 以运行 OpenKVM 的账号验证

# 在每个计算节点执行，ENCAP_IP 填本节点的隧道地址
ENCAP_IP=192.0.2.11
sudo apt-get install openvswitch-switch ovn-host
sudo systemctl enable --now openvswitch-switch
sudo ovs-vsctl get Open_vSwitch . external_ids:system-id
sudo ovs-vsctl set Open_vSwitch . external_ids:ovn-remote=tcp:192.0.2.10:6642 \
  external_ids:ovn-encap-type=geneve external_ids:ovn-encap-ip="$ENCAP_IP"
sudo systemctl enable --now ovn-host
sudo ovs-vsctl br-exists br-int
sudo ovn-appctl -t ovn-controller connection-status
```

各节点的 `system-id` 必须稳定且唯一，控制端和远端 SSH 账号需要有权查询本节点的 OVS 数据库与 `ovn-controller` 控制套接字。用 `api "$BASE/nodes" | jq '.[] | {id,online,ovn_chassis}'` 核对各节点身份，控制器连接就绪的节点会报告 `ovn_chassis`。

```bash
NET=$(api -d '{"name":"private","spec":{"network_mode":"ovn"}}' "$P/networks" | jq -er .id)
wait_ready "$P/networks/$NET"
# 用前文的 POST "$P/servers" 创建虚拟机，network_id 均填同一个 NET
api "$P/servers/$VM" | jq '{id,node_id,network_id:.spec.network_id,port}'
```

每个网络有独立的逻辑交换机。每台 VM 在创建事务中预留一个端口，UUID 与 VM 相同，地址池为本网络 /24 的 `.10` 至 `.254`。来宾启用 DHCPv4 后取得对应地址，端口安全规则检查源 MAC 和 IPv4。广播限制在所属逻辑网络内，项目成员只能引用本项目的网络。启用浮动 IP 后，DHCP 还会通告该子网的 `.2` 作为默认网关。创建网络时可显式指定 `network_mode: "nat"` 使用节点本地 NAT。

## 项目安全组

安全组适用于 OVN 网络。项目成员可以创建安全组，并将本项目的一个或多个组绑定到虚拟机。未绑定安全组的端口沿用项目网络的转发策略。绑定后，入站和出站的新连接默认拒绝，任一绑定组中的匹配规则均可放行。OVN 自动放行已获准连接的应答流量。ARP、迁移使用的 RARP 和 OVN 原生 DHCPv4 使用独立的基础规则。

以下示例允许 `10.96.0.0/24` 内的客户端访问来宾的 TCP 443，并允许来宾向 `10.96.0.53` 发送 UDP DNS 查询。请将示例网段和地址替换为实际值。沿用前文的 `api`、`P`、`VM` 和 `wait_ready`。

```bash
SG=$(api -d '{"name":"web","spec":{"rules":[
  {"direction":"ingress","protocol":"tcp","remote_cidr":"10.96.0.0/24","port_min":443,"port_max":443},
  {"direction":"egress","protocol":"udp","remote_cidr":"10.96.0.53/32","port_min":53,"port_max":53}
]}}' "$P/security-groups" | jq -er .id)
wait_ready "$P/security-groups/$SG"
api -X PUT "$P/servers/$VM/security-groups" \
  -d "$(jq -nc --arg id "$SG" '{security_group_ids:[$id]}')"
wait_ready "$P/servers/$VM"
api "$P/servers/$VM" | jq '{node_id,port,security_group_ids:.spec.security_group_ids}'
```

创建 VM 时也可直接传入 `spec.security_group_ids`，端口创建与安全组绑定在同一 OVN 事务中完成。规则的 `protocol` 支持 `any`、`tcp`、`udp`、`icmp`，均用于 IPv4。省略 `remote_cidr` 匹配任意 IPv4 地址，入站匹配源地址，出站匹配目的地址。TCP 与 UDP 可同时省略两项端口边界以匹配全部目标端口，或指定 1–65535 内的闭区间。

`PUT P/security-groups/{id}/rules` 接收完整的 `{"rules":[...]}`，以一个事务替换所有规则，对该组的所有成员生效。`{"rules":[]}` 清空该组的业务放行规则。`PUT P/servers/{id}/security-groups` 替换该 VM 的完整组列表，传 `{"security_group_ids":[]}` 可解除所有绑定。写入返回 202，轮询对应资源至 `ready` 确认北向配置已同步至南向库。失败可通过 `actions/retry` 重试。存在绑定或待处理绑定的组不能删除。

冷迁移、热迁移和回滚复用同一个 OVN 逻辑端口，组成员关系与宿主机无关。迁移期间可更新组规则。变更单台 VM 的组列表需等该 VM 完成迁移。

## 浮动 IPv4

每个启用公网绑定的租户网络拥有独立逻辑路由器和外部逻辑交换机。活动网关将入站流量按浮动地址 DNAT 至来宾固定地址，出站流量 SNAT 为同一个浮动地址。外部交换机过滤未映射的 IP 流量，来宾端口继续执行本项目安全组。

以下地址为文档示例。实际部署须取得上游可路由到该二层网络的 IPv4 地址，预留整段分配范围，并从外部 DHCP 地址池中排除该范围。在网关节点上将专用外网接口接入 provider bridge。例如，首次配置名为 `public` 的物理网络可执行以下命令。已有其他 bridge mappings 时，将 `public:br-public` 追加到现有映射。

```bash
# 在每个候选网关执行，eno2 替换为连接同一外网二层或 VLAN 的专用接口
sudo ovs-vsctl --may-exist add-br br-public
sudo ovs-vsctl --may-exist add-port br-public eno2
sudo ip link set eno2 up
sudo ovs-vsctl set Open_vSwitch . external_ids:ovn-bridge-mappings=public:br-public
sudo ovs-vsctl get Open_vSwitch . external_ids:system-id

# 在 OpenKVM 控制端的服务环境中配置，并重启控制服务
export OPENKVM_FLOATING_POOL=198.51.100.96/28
export OPENKVM_EXTERNAL_GATEWAY=198.51.100.1/24
export OPENKVM_EXTERNAL_PHYSNET=public
export OPENKVM_GATEWAY_CHASSIS=compute-a,compute-b  # 替换为实际 system-id，首选在前
```

分配范围是物理网段内专供 OpenKVM 使用的地址块。分配器跳过物理网段的网络地址、广播地址和上游网关。每个租户网络首次绑定时额外占用一个地址作为路由器外接口地址，最后一次解绑时一起回收。更换分配范围、物理网关或 physnet 前应先解绑并释放已有地址。调整网关候选列表可保留全部绑定。已有来宾若在启用此功能前取得 DHCP 租约，可在首次绑定后续租，并用 `ip route` 核对默认网关为本子网的 `.2`。静态配置的来宾需自行设置这条路由。

```bash
# 沿用前文的 P、VM、api、wait_ready。先为服务端口配置所需的安全组规则。
FIP=$(api -d '{"name":"web-public"}' "$P/floating-ips" | jq -er .id)
api -X PUT "$P/floating-ips/$FIP/binding" -d "$(jq -nc --arg vm "$VM" '{server_id:$vm}')"
wait_ready "$P/floating-ips/$FIP"
api "$P/floating-ips/$FIP" | jq '{status,floating_ip}'

# 解绑后地址仍属于项目，可以再次绑定；释放后返回全局地址池
api -X DELETE "$P/floating-ips/$FIP/binding"
wait_ready "$P/floating-ips/$FIP"
api -X DELETE "$P/floating-ips/$FIP"
```

每台 VM 可绑定一个浮动地址。迁移、回滚及控制端重启复用原固定地址、逻辑端口和路由器映射。绑定或解绑执行期间保留地址与 VM 的关联，阻止提前释放地址或删除来宾。绑定的 `ready` 表示 OVN 已将配置同步至南向库。解绑还会等待 OVN chassis 确认转发配置已更新。若超时，地址保持预留，可在节点恢复后通过 `POST P/floating-ips/{id}/actions/retry` 重试。

### 外网网关高可用

配置多个 system-id 后，OpenKVM 将候选和优先级写入各租户路由器的外部网关端口。OVN 通过 Geneve 隧道上的 BFD 检测节点可达性，自动选择优先级最高的可用网关。主节点恢复后可自动回切。切换期间可能短暂丢包，应用应能重连原浮动 IP。安全组始终绑定在原来宾逻辑端口上。

每个候选都需要相同的 physnet 映射、到同一上游网关的二层连接，以及到其他候选和计算节点的隧道连通性。部署两个网关时，应让每个受保护租户网络在独立计算节点上有活动端口。原生多候选组只剩一个可达候选时，OVN 需要它与该网络至少一个引用节点保持活动 BFD 会话，避免孤立节点接管。整个集群只有两个 chassis 时，单机断电可能导致这一条件无法满足。BFD 监测隧道连通性；外网物理接口和上游的检查需另行启用。

原有单节点配置仍可使用。增加、删除或重排候选后，重启 OpenKVM 即可更新已有网关，失败的更新由后台重试。以租户网络 UUID 设置 `NET` 后，可以在有对应 OVN 数据库访问权限的节点上核对配置和当前归属。

```bash
ovn-nbctl --db="$OPENKVM_OVN_NB_DB" lrp-get-gateway-chassis "gw-public-$NET"
# SB_DB 为部署使用的 OVN 南向数据库地址
ACTIVE=$(ovn-sbctl --db="$SB_DB" get Port_Binding "cr-gw-public-$NET" chassis)
ovn-sbctl --db="$SB_DB" get Chassis "$ACTIVE" name
```

### 外网上联健康检查

在每个网关的 provider bridge 上配置一个固定的探测 IPv4 地址。地址须彼此不同，与上游网关同网段，并位于浮动 IP 池和 DHCP 分配范围之外。以下示例假定 `br-public` 和外网端口已按前文配置；请将示例地址替换为实际预留地址，并通过宿主机网络配置持久化。

```bash
# 在 compute-a 执行；compute-b 使用 198.51.100.3/24
sudo ip link set br-public up
sudo ip addr add 198.51.100.2/24 dev br-public
ping -4 -I br-public -c 2 198.51.100.1

# 在 OpenKVM 服务环境设置，并重启控制服务
export OPENKVM_GATEWAY_CHASSIS=compute-a,compute-b
export OPENKVM_GATEWAY_UPLINKS='[{"chassis":"compute-a","ssh_host":"gw-a","interface":"eno2"},{"chassis":"compute-b","ssh_host":"gw-b","interface":"eno3"}]'
```

`chassis` 填 OVN system-id，`interface` 填接入 provider bridge 的实际外网端口。后台通过 `ssh_host` 指定的 OpenSSH 主机名或别名在候选节点上执行只读探测。为服务账户配置密钥、已核验的主机密钥和 SSH 别名；该账户需要能读取 OVS 配置和接口载波，并运行 `ip`、`ping`。网关与 OpenKVM 同机时可省略该项，在控制端本地执行。上游网关需要允许这些探测地址的 ICMP Echo。

后台并行核对各节点身份、physnet 映射、外网端口归属和载波，从对应 provider bridge 向 `OPENKVM_EXTERNAL_GATEWAY` 发包。每轮结束后间隔 5 秒，每个节点一次探测最多 8 秒。连续两次失败才排除节点，连续两次成功才恢复资格。SSH 无法连接也会使该节点无法通过探测。存在健康候选时，OVN 按原配置优先级接管或回切；所有探测都失败时保留上次网关组，并在后续轮次继续探测。上游整体中断时，恢复外网访问仍需至少一条可用路径。

首次启用时沿用配置的网关顺序，采样收敛后更新共享的 OVN HA 网关组。所有已绑定浮动 IP 的租户路由器引用同一组，各自保留原浮动地址、NAT 和安全组。控制端重启期间，OVN 继续沿用已发布的成员。取消 `OPENKVM_GATEWAY_UPLINKS` 并重启后恢复原有的静态候选配置。

```bash
# 启用上联检查时，查询共享组成员和优先级；当前活动节点仍按前文查询南向库。
ovn-nbctl --db="$OPENKVM_OVN_NB_DB" ha-chassis-group-list "openkvm-uplinks-$OPENKVM_EXTERNAL_PHYSNET"
```

### 查询网关状态和故障告警

管理员可以查询各候选节点的接口载波、上游可达性，以及每个租户网络实际使用的网关。OpenKVM 在控制端使用 `ovsdb-client` 持续订阅 OVN 南向库的端口绑定，并用 `ovn-sbctl` 解析 chassis 名称。控制服务账号需要相应的只读权限。上联探测和既有转发在归属订阅中断期间仍独立运行。

```bash
# 沿用登录示例中的 api 和 BASE（以 /v1 结尾）
api "$BASE/gateways" | jq '{ownership_monitor,gateways,networks}'
api "$BASE/gateways/alerts" | jq '.[] | {chassis,interface,fault_since,fault_reason,checked_at,stale}'
api "$BASE/gateways/events?limit=50" | jq '.[] | {id,observed_at,type,reason,network_id,from_chassis,to_chassis}'
```

节点的 `interface_state` 为 `up`、`down` 或 `unknown`，`upstream_state` 为 `reachable`、`unreachable` 或 `unknown`。例如接口断开时，上游探测会跳过；SSH 连接失败时，两项都显示 `unknown`。这两项反映最近一次采样，`health` 反映连续两次采样确认的结果。`checked_at` 是采样时间，超过 45 秒的历史样本标记为 `stale: true`。尚未启用探测的节点也会列出，采样字段显示未知。

故障确认时生成一次 `gateway_fault` 告警，恢复确认时生成 `gateway_recovered` 并关闭该告警。持续故障在控制端重启后仍可查询。每个网络的 `active_chassis` 来自实际端口绑定；已观测到空绑定时状态为 `unbound`，没有当前订阅的观测时为 `unknown`。

归属从高优先级切换到低优先级时记录 `failover`，反向记录 `failback`，配置列表之外的归属变化记为 `gateway_changed`。事件包含项目、网络、原网关、新网关和 UTC 观测时间。能关联已确认探测时，原因包含 `interface_down`、`upstream_unreachable`、`probe_unavailable` 或 `uplink_recovered`。仅能确认 OVN 归属变化时，记录 `ovn_binding_changed` 或 `higher_priority_chassis_selected`。

事件保存在所选元数据库中，按事件 ID 从新到旧返回。默认每页 50 条，可用 `limit=1..200` 调整，将本页最后一个 ID 作为下一页的 `before`。`observer_disconnected` 和 `observer_connected` 标记订阅边界。断连或停机期间的中间切换无法重建；重连若发现归属已变，会以 `observation_gap` 标记首次重新观测的时间。

### 网关 Webhook 通知

管理员可为控制端配置一个 HTTP 或 HTTPS 接收地址，配置保存后立即生效。新确认的网关故障（`gateway_fault`）、恢复（`gateway_recovered`）、每个租户网络的切换（`failover`）、回切（`failback`）和其他网关归属变化（`gateway_changed`）都会产生独立的投递记录。推送从启用后的新事件开始。

```bash
# BASE 和 api 沿用登录示例。请将地址替换为你的接收服务。
HOOK="$BASE/gateways/webhook"
api -X PUT "$HOOK" -d '{"url":"https://alerts.example.com/openkvm/gateway"}'
api "$HOOK"
api "$HOOK/deliveries?limit=20" | jq '.[] | {event_id,event_type,state,next_attempt_at}'
# EVENT_ID 取自上一步。按事件查看每次尝试的开始时间、结束时间、结果和 HTTP 状态码。
api "$HOOK/deliveries/$EVENT_ID" | jq '{endpoint_id,destination_origin,state,attempts}'
```

接收端会收到 `POST`，正文为 `application/json`，与 `GET /v1/gateways/events` 中对应的单条事件一致。`X-OpenKVM-Event` 为事件类型，`Idempotency-Key` 为 `<endpoint_id>/<event_id>`。接收端应持久保存这个键并用它去重。响应超时或控制端在接收端处理后中断，均可能导致同一事件重复到达。接收端可使用事件 ID 判断新旧，较早的事件可能因重试而晚到。

事件和待投递任务在同一个数据库事务内写入。后台发送与网关选主独立运行，每次请求超时 8 秒，收到 2xx 即记为成功。连接失败、超时或其他 HTTP 状态触发退避重试，重试间隔依次为 5 秒、30 秒、2 分钟、10 分钟、30 分钟。3xx 响应按本次投递失败处理。控制端重启后继续执行已排期任务；中断时正在发送的尝试最多等待 30 秒即可重新领取，结果无法确认时标记为 `unknown`。

投递状态依次可见 `pending`、`sending`、`retrying`，最终为 `delivered`、`failed` 或 `cancelled`。投递列表按事件 ID 倒序排列，支持与事件列表相同的 `before` 和 `limit` 分页。用尽六次自动尝试后，管理员可在原地址仍生效时手动再试一次，沿用同一去重键和历史记录。

```bash
api -X POST "$HOOK/deliveries/$EVENT_ID/actions/retry"
# 停用通知
api -X DELETE "$HOOK"
```

更换或删除地址会取消旧地址尚在排队或等待重试的任务；已开始的请求可完成，失败后结束投递。重复保存相同地址会保留其 ID 和队列。管理员配置接口返回完整地址，历史记录只显示地址的协议、主机和端口以及地址配置 ID。

## 虚拟机迁移

项目成员可将虚拟机迁往另一个已注册、已启用的 KVM 节点。请求使用节点 ID。`cold` 要求来宾已经正常关机，迁移后保持关机。`live` 要求来宾正在运行且没有进行中的 libvirt 作业。目标节点需要能访问相同路径的镜像、系统盘、数据卷和种子盘。

```bash
# P、VM、NODE 和 api 沿用前文示例。NODE 应与当前 node_id 不同。
api -X POST "$P/servers/$VM/migrations" \
  -d "$(jq -nc --arg target "$NODE" '{mode:"live",target_node_id:$target}')" |
  jq '{id,node_id,migration}'
api "$P/servers/$VM" | jq '{node_id,status,operation,migration}'
```

受理返回 202。查询虚拟机可看到最近一次迁移的 ID、阶段、起止时间和说明。后台在受理时以及开始传输前检查目标 CPU、内存、共享目录与项目网络。迁移期间两端均预留计算资源，项目配额和共享磁盘只计一份。OVN 的关机和热迁移始终使用原逻辑端口，IP、MAC 和 DHCP 配置随端口保留。热迁前，后台核对目标逻辑端口 ID 和本次迁移的 TAP 名称均未被占用。将源、目标列为允许绑定的节点前，先为即将创建的目标 TAP 安装 UDP 规则。TCP 继续使用双端投递，保留原有连接和首个 SYN 的转发路径。

预复制期间，目标 TAP 丢弃入站 UDP 副本。控制端预先订阅源域 UUID 的生命周期事件并连接目标节点，读到完整的 `Suspended Migrated` 通知行后立即提交该 TAP 的放行命令，让来宾恢复前到达的 UDP 可以排队。事件缺失或写入失败时，匹配来宾 MAC 的 RARP 仍可触发放行。交接期间仍可能出现丢包及回执乱序。成功或回滚后，后台核实唯一归属和运行端流表，再撤销临时规则。撤销失败时保留两端资源预留并重试。

两端 QEMU 和 libvirt 支持 MultiFD 时，可在控制端设置 `OPENKVM_OVN_MIGRATION_MULTIFD=true` 并重启控制服务，让受 UDP 保护的 OVN 热迁移使用两个并行内存传输通道。默认沿用原传输方式。该选项适用于迁移传输，业务 UDP 和 TCP 探针设置相同。

控制端设置 `OPENKVM_OVN_UDP_RECOVERY=true` 并重启后，受保护的 OVN 热迁移会提前订阅源 QEMU 的切换阶段，并在目标 TAP 上对恢复初期的 IPv4 UDP 回包短暂定时发送。该选项默认关闭，可与 MultiFD 独立配置。启用前在每个候选节点安装下列文件。节点需有 Python 3、nftables、支持 libbpf 的 tc、内核 IFB、fq、clsact 和支持 `bpf_skb_set_tstamp` 的 TC BPF。迁移端的 libvirt/QEMU 还须支持 `--available-switchover-bandwidth`。该选项的热迁移逐包实测数据保存在本地验收归档中（未纳入 Git 仓库）。

```sh
# 从仓库根目录在 Linux 上构建 BPF 对象，需要支持 BPF 的 clang 和 Linux UAPI 头文件
mkdir -p dist/udp-recovery
clang -O2 -g -target bpf -I"/usr/include/$(gcc -dumpmachine)" \
  -c service/scripts/udp-recovery/pacing.bpf.c -o dist/udp-recovery/pacing.bpf.o
sudo install -d /usr/local/lib/openkvm/udp-recovery
sudo install -m 755 service/scripts/udp-recovery/node-helper /usr/local/lib/openkvm/udp-recovery/
sudo install -m 644 dist/udp-recovery/pacing.bpf.o /usr/local/lib/openkvm/udp-recovery/
```

在 Linux x86-64、QEMU 10.2.1、单队列 vhost-net 的源节点上，还可安装接收队列观察程序。它先在本域 TAP 检测入站 IPv4 UDP，再观察本次热迁移线程解绑接收队列的时点并通知目标。构建需要 libbpf 开发包，运行需要 libbpf 1.x、可读的 libvirt PID 文件、tracefs、打开本域 TAP 上 AF_PACKET 套接字及加载 tracepoint BPF 的权限。其他节点仍可使用 libvirt、QEMU 阶段通知和目标 RARP。以下命令接续上一步。

```sh
clang -O2 -g -target bpf -I"/usr/include/$(gcc -dumpmachine)" \
  -c service/scripts/udp-recovery/rx-stop.bpf.c -o dist/udp-recovery/rx-stop.bpf.o
cc -O2 -Wall -Wextra service/scripts/udp-recovery/watch-rx.c -lbpf -o dist/udp-recovery/watch-rx
sudo install -m 755 service/scripts/udp-recovery/source-watch dist/udp-recovery/watch-rx /usr/local/lib/openkvm/udp-recovery/
sudo install -m 644 dist/udp-recovery/rx-stop.bpf.o /usr/local/lib/openkvm/udp-recovery/
```

| `migration.stage` | 含义 |
| --- | --- |
| `queued` | 已预留目标容量，等待执行 |
| `transferring` | 已记录传输意图，正在执行或核实两端结果 |
| `committing` | libvirt 已确认传输或后台已核实目标接管，正在确认最终状态并清理源端的持久定义 |
| `succeeded` | 虚拟机归属已切换，源节点预留已释放 |
| `rolled_back` | 本次迁移已撤回，源节点保有归属，目标计算资源预留已释放 |

控制端恢复后会继续核对同一任务。目标已接管时会完成归属切换，源端完好且传输失败时会回滚。两端同时运行、主机不可达或状态无法判定时，记录保持待处理，`migration.message` 给出原因。此时启停和删除会返回 409。恢复连通性后后台自动复核；若外部管理工具导致两端都在运行，需要运维人员先确认共享磁盘的写入方并处理冲突。

热迁移使用 libvirt 托管直连模式。控制端需要能认证两个 libvirt 端点，源宿主机还需要能够解析并连接目标宿主机的迁移地址与端口。若各宿主机使用了不可路由或相同的 `hostname`，应在各节点的 `/etc/libvirt/qemu.conf` 中显式设置 `migration_host = "<本节点集群互通IP>"`；若某台 KVM 节点同时作为 NFS 服务端直接导出本地目录，还需在该节点的 `/etc/libvirt/qemu.conf` 中配置 `shared_filesystems = [ "/var/lib/openkvm-native/objects" ]`（按实际 `objects` 路径填写）并重启 `libvirtd`。SSH 管理连接和 QEMU 内存传输使用不同通道，请为迁移流量配置可信专网或 libvirt 原生迁移 TLS。虚拟机默认使用 `host-passthrough` CPU；若集群包含不同代际 CPU（例如 Zen 4 与 Zen 1），可在控制端配置 `cpu_model`（如 `"EPYC"`）或 `OPENKVM_CPU_MODEL=EPYC` 统一使用兼容基线模型，从而支持任意方向热迁移。新建磁盘定义使用 `cache="none"`，已有 VM 的实际缓存模式由 libvirt 进行迁移安全检查。节点本地 NAT 的租约和连接状态各自独立，保持来宾网络会话需要部署环境提供相应的网络连续性。

## 验证

```bash
go -C service test ./...
go -C service vet ./...
(cd web && npm ci && npm test && npm run build)
```

自动化测试使用实际的 HTTP 路由、临时数据库、磁盘文件和任务执行器，在宿主机命令边界替换 libvirt。Linux/KVM 真机验收脚本会创建临时项目，上传指定镜像，创建网络、卷和虚拟机，检查电源状态与卸载操作，并清理本次资源。脚本需要 Bash、curl、jq 和一个管理员令牌。

```bash
OPENKVM_TOKEN="$TOKEN" bash service/scripts/smoke.sh ./boot.raw ~/.ssh/id_ed25519.pub
```

在有两个可调度节点的测试集群中，设置 `OPENKVM_SMOKE_MIGRATION=1` 可额外验证运行中迁出、关机后迁回、归属更新和电源状态。对 OVN 来宾还会比较两次迁移前后的 IP/MAC。

在安装 OVN/OVS 的 Linux 上可运行以下集成测试。第一条启动临时数据库和 northd，用 `ovn-trace` 核对跨项目隔离、端口防伪、入站及出站 ACL 与切换后的流表。第二条创建两个网关节点、一个独立计算节点及三个来宾，通过内核 Geneve 隧道验证 DHCP、ICMP 和浮动地址双向 NAT。测试会移动来宾网卡，分别模拟整机离线、仅外网接口断开、接口有载波但上游不可达，验证备用接管、恢复回切、两个项目的公网访问、TCP 放行与拦截，以及解绑后的访问撤销。第二条需要 root、iproute2、iputils ping、curl、Python 3 和带 udhcpc、httpd 的 busybox，测试退出时清理命名空间。

```bash
OPENKVM_TEST_OVN=1 go -C service test -count=1 -run TestOVNLogicalFlows ./internal/libvirt
sudo env OPENKVM_TEST_OVN=1 OPENKVM_TEST_OVN_DATAPLANE=1 go -C service test -count=1 -v -run TestOVNLogicalFlows ./internal/libvirt
```
