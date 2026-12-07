# 使用 Docker Compose 部署 OpenKVM

此配置适用于 Linux amd64 上的 Docker Engine 和 Compose v2 或更高版本。它启动 PostgreSQL 18、Go 控制端及提供 React 管理台的 Nginx。宿主机负责运行 libvirt、QEMU/KVM 和来宾虚拟机。默认使用 libvirt NAT 网络。

## 首次启动

1. 在控制宿主机安装并启动 libvirt（Ubuntu 24.04/26.04 或 Debian 12/13 可在仓库根目录运行 `sudo bash deploy/install-systemd.sh --virt-only` 自动检查虚拟化条件并安装校验 libvirt/QEMU），确认 `sudo virsh -c qemu:///system nodeinfo` 和 `sudo virt-host-validate qemu` 能检测到 KVM。控制端挂载 `/run/libvirt` 访问宿主机套接字。用本地 NAT 时需要可用的 NAT、DHCP 和 `clean-traffic` 过滤器。
2. 从仓库根目录进入部署目录。为控制端准备数据目录，并保证宿主机 QEMU 账号可以遍历目录和访问磁盘文件。

   ```sh
   cd deploy
   sudo install -d -m 0711 /var/lib/openkvm /var/lib/openkvm/objects
   (umask 077 && cp -n .env.example .env)
   ```

3. 编辑 `.env`。分别为 `POSTGRES_PASSWORD`（数据库管理员）和 `OPENKVM_DB_PASSWORD`（应用角色）生成独立密码，例如各运行一次 `openssl rand -hex 32`。在 Compose 环境文件中用单引号包住含字面量 `$` 的值。已有 bbolt 项目先按下方的迁移步骤操作。
4. 在 `deploy/` 执行下列命令。

   ```sh
   docker compose config -q
   docker compose up -d --build --wait
   docker compose ps
   curl -fsS http://127.0.0.1:8088/healthz
   docker compose exec api virsh -c qemu:///system nodeinfo
   ```

在宿主机打开 `http://127.0.0.1:8088`，使用配置的管理员账号和密码登录。远程访问可通过 SSH 转发 `ssh -L 8088:127.0.0.1:8088 operator@kvm-host`。需要通过 NAT 端口映射提供服务时，可在 `.env` 设置 `OPENKVM_WEB_BIND_ADDRESS=0.0.0.0`。HTTP 直接传输登录密码和会话令牌。

Web 和 API 使用宿主机网络，默认分别绑定回环端口 8088 和 8080。端口冲突时修改 `.env` 中的 `OPENKVM_WEB_PORT` 或 `OPENKVM_API_PORT`。浏览器通过 Web 同源访问 `/v1/` 和 `/healthz`。PostgreSQL 使用隔离的网络命名空间，API 通过共享的 Unix 套接字和 SCRAM 密码连接数据库。健康检查依次确认数据库版本表可读和 API 可响应。节点在线状态可在管理台的节点页面查看。

默认 Compose 部署首次启动时，API 会在宿主机生成 `deploy/config/openkvm.json`，管理员用户名和密码均为 `admin`。修改文件后，在 `deploy/` 执行 `docker compose restart api`。配置目录挂载到容器的 `/etc/openkvm`，重建容器也会使用同一份文件。

## 配置前端 HTTPS 证书

管理台默认通过 HTTP 提供服务。在 `deploy/web.env` 填写证书链和配套私钥的 URL 后，Web 容器中的 Nginx 会在同一端口提供 HTTPS。以下命令均在宿主机的 `deploy/` 目录执行，当前服务器的目录为 `/opt/openkvm/deploy`。

**1. 准备证书文件。** 当前服务器已有 `tls/web.crt` 和 `tls/web.key`，可直接进行第 2 步。新部署请准备 PEM 格式的证书链和配套的、可供 Nginx 无人值守启动的无口令私钥。证书的 SAN 应包含用户访问面板时使用的域名。证书链按站点证书在前、中间证书在后的顺序排列。将下面的源路径换成实际路径后执行：

```sh
sudo install -d -m 0700 tls
sudo install -m 0644 /path/to/fullchain.pem tls/web.crt
sudo install -m 0600 /path/to/privkey.pem tls/web.key
```

**2. 编辑前端配置。** Compose 将宿主机的 `deploy/tls/` 只读挂载到 Web 容器的 `/etc/nginx/openkvm-tls/`。使用本地证书时，在 [web.env](web.env) 中填写容器内的绝对路径：

```dotenv
OPENKVM_WEB_CERT_URL=file:///etc/nginx/openkvm-tls/web.crt
OPENKVM_WEB_KEY_URL=file:///etc/nginx/openkvm-tls/web.key
```

若证书链由远程服务分发，只需将第一行改为 `OPENKVM_WEB_CERT_URL=https://certs.example.com/openkvm/fullchain.pem`。该 URL 应直接返回 PEM 文件，Web 容器须能验证下载站点的 HTTPS 证书。私钥可以继续使用第二行的本地文件。

**3. 应用配置。** 新安装可在首次执行 `docker compose up -d --build --wait` 之前完成以上配置。已有部署沿用原 Compose 项目及覆盖文件，只重建 Web：

```sh
docker compose up -d --no-deps --force-recreate --wait web
docker compose ps web
```

**4. 验证 HTTPS。** 在服务器上用证书对应的域名验证证书和 API 代理。将示例域名换成实际域名，端口换成 `OPENKVM_WEB_PORT` 的值（默认 `8088`）：

```sh
panel_host=panel.example.com
panel_port=8088
curl --fail --show-error --resolve "${panel_host}:${panel_port}:127.0.0.1" \
  "https://${panel_host}:${panel_port}/healthz"
```

预期响应为 `{"status":"up"}`。使用私有 CA 时，给命令加上 `--cacert /path/to/root-ca.pem`；使用自签名站点证书时，可指定经过核对的 `--cacert tls/web.crt`。浏览器通过 NAT 访问时，打开 `https://证书域名:映射的公网端口/`，客户端也需要信任签发证书的 CA 或该自签名证书。

**续签和恢复 HTTP。** URL 相同时，更新两份本地文件或远端证书后执行 `docker compose restart web`，再运行上述 HTTPS 验证。URL 有改动时执行第 3 步的重建命令。要恢复默认 HTTP，在 `web.env` 中保留两行并清空等号后的值，再执行第 3 步，以 `curl -fsS http://127.0.0.1:8088/healthz` 验证。

若 Web 启动失败，执行 `docker compose logs --tail=50 web`。两个 URL 必须同时设置。下载失败时核对容器内文件路径或远端 HTTPS 地址；Nginx 报 `key values mismatch` 时检查私钥是否与站点证书配对。

## 通过 `-c` 指定后端配置

在 `deploy/` 下复制 [JSON 示例](openkvm.example.json)，然后加入 [Compose 覆盖文件](compose.config.yaml)。覆盖文件会把 `openkvm.json` 只读挂载到 API 容器，并在启动命令中传入 `-c /etc/openkvm/openkvm.json`。

```sh
(umask 077 && cp -n openkvm.example.json openkvm.json)
docker compose -f compose.yaml -f compose.config.yaml config -q
docker compose -f compose.yaml -f compose.config.yaml up -d --build --wait
```

示例沿用 Compose 的 PostgreSQL Unix 套接字。数据库密码由 `.env` 中的 `OPENKVM_DB_PASSWORD` 通过 `PGPASSWORD` 提供，管理员账号和密码从 JSON 读取。若部署使用自定义端口或数据目录，可从 JSON 省略 `listen` 和 `data_dir`，由 Compose 统一设置。显式填写时，回环监听端口须与 `OPENKVM_API_PORT` 相同，数据目录须与 `OPENKVM_DATA_DIR` 的绝对挂载路径相同。

更改 `admin_username` 或 `admin_password` 后，重建 API 容器会对原管理员账号应用新值并撤销其旧会话。首次从旧版升级时匹配原有的 `admin` 管理员。相同配置重复启动时，管理台修改过的密码继续有效。

已有部署应沿用原项目名、环境文件及 SSH、OVN 等覆盖文件，在原命令末尾的子命令前追加 `-f compose.config.yaml`。编辑 JSON 后用相同的 Compose 文件组合执行 `up -d --no-deps --force-recreate --wait api`，让 API 容器重新挂载并读取文件。[完整配置说明](../docs/operations.md#使用后端配置文件)

## 核对本机 KVM 和磁盘权限

从保留的测试环境切换到真实宿主机时，先检查 Compose 覆盖文件。若曾把空目录挂到容器的 `/run/libvirt`，移除该覆盖项，沿用主配置的同路径挂载，再以原项目名、环境文件和数据卷执行 `docker compose up -d --wait`。在部署目录运行以下命令，宿主机与容器应显示同一个主机 UUID。

```sh
sudo virsh -c qemu:///system capabilities | grep -m1 '<uuid>'
docker compose exec -T api virsh -c qemu:///system capabilities | grep -m1 '<uuid>'
docker compose exec -T api virsh -c qemu:///system nwfilter-dumpxml clean-traffic
```

API 容器负责生成磁盘，宿主机上的 QEMU 进程负责打开文件。用 `namei -l "$OPENKVM_DATA_DIR/objects"` 检查每一级父目录的遍历权限，包括数据目录上方的私有测试目录。在使用 `libvirt-qemu` 账号的 Ubuntu 主机上，可用 `sudo -u libvirt-qemu test -x "$OPENKVM_DATA_DIR/objects"` 检查；如某一级私有父目录阻止遍历，可仅对该目录授予 `sudo setfacl -m u:libvirt-qemu:--x /实际的父目录`。请按宿主机实际的 QEMU 账号替换用户名。

对一台已启动的测试虚拟机，在宿主机设置 `VM_ID` 为创建响应中的 UUID，`OPENKVM_DATA_DIR` 为 Compose 使用的绝对路径。下面的检查可确认硬件加速、域的磁盘来源，以及容器和宿主机是否访问同一个系统盘文件。

```sh
sudo virsh -c qemu:///system qemu-monitor-command "$VM_ID" '{"execute":"query-kvm"}'
sudo virsh -c qemu:///system domblklist "$VM_ID" --details
disk="$OPENKVM_DATA_DIR/objects/$VM_ID.qcow2"
sudo stat -Lc '%d:%i %a %U:%G %n' "$disk"
docker compose exec -T api stat -Lc '%d:%i %a %U:%G %n' "$disk"
```

核对 `query-kvm` 返回的 `present` 和 `enabled` 均为 `true`，并比较两次 `stat` 的设备号和 inode。属主名称按各自系统的账号库显示，跨容器核对 UID/GID 可改用 `%u:%g`。

### 2026-12-04 本机 API 验收

在 Ubuntu 26.04 WSL2 上复用 Compose 项目 `openkvm-compose-check-eawt2qe` 及原 PostgreSQL 卷，安装宿主机 libvirt 12.0.0 和 QEMU 10.2.1。API 容器接入宿主机的 `/run/libvirt`。测试目录原为 `0700`，宿主机的 `libvirt-qemu` 账号无法遍历。给这一层父目录增加该账号的 `--x` ACL 后，QEMU 可访问 `data/objects`，测试环境的 `.env` 仍为 `0600`。

测试 VM 为 `de7e3bab-0232-43ba-ab1c-11145ef131ab`，使用 CirrOS 0.6.3、1 个 vCPU、512 MiB 内存、2 GiB 系统盘和 1 GiB 独立数据卷。下表的 `P` 表示 `/v1/projects/{project_id}`。

| API 操作 | 独立核验 |
| --- | --- |
| `POST P/servers` 返回 `202` | 资源到达 `ready` 并自动启动。API 与 libvirt 均报告 `running`，QMP 的 `query-kvm` 返回 `present=true, enabled=true`。 |
| `POST P/servers/{id}/actions/shutdown` 后再调用 `actions/start` | 首次正常关机后，libvirt 显示 `shut off (shutdown)`。显式启动返回 `202`，约 0.24 秒后 API 和宿主机均确认 `running`。 |
| 来宾读写磁盘，再次调用 `actions/shutdown` | 来宾写入系统盘，并在新建数据卷的 1 MiB 偏移写入 512 字节测试标记并同步。第二次 ACPI 关机约 2.51 秒后确认，宿主机使用只读 `qemu-io` 从同一卷读回全部标记。 |
| `DELETE P/servers/{id}` 返回 `202` | 轮询详情得到 `404`，宿主机按域名和 UUID 查询均已无该域。系统盘与种子 ISO 已移除；原镜像 SHA-256 一致，独立卷仍可读回标记，项目网络仍为活动状态。 |

四个磁盘文件在 API 容器和宿主机上的绝对路径、设备号和 inode 全部一致。运行时核对了实际 QEMU 进程的文件描述符：`libvirt-qemu` 以读写方式打开 `vda` 和 `vdb` 的 qcow2，以只读方式打开 raw 基础镜像和种子 ISO。关机后另用 `qemu-img info --backing-chain` 确认系统盘引用了该项目上传的 raw 文件。

首次关机的 150 秒观察窗口超时。来宾已收到 ACPI 电源事件，当时仍在初始化；宿主机连接跟踪显示该来宾持续重试 `169.254.169.254:80`。仅对测试来宾临时快速拒绝该元数据连接后，最终确认正常关机。该临时规则已随本机验收结束撤销。自动化验收应在来宾启动完成后发送关机请求，并轮询 `GET P/servers/{id}/runtime` 至 `shut off`。[电源操作 API](../docs/api.md)

保留的项目 ID 为 `054702ff-0f55-42ac-96a4-66c8fade1f3d`，镜像、NAT 网络、独立数据卷及验收记录都可供后续开发使用。在本机 WSL 的仓库根目录可用以下命令定位现场；`checks.jsonl`、`running.xml` 和 `backing-chain.json` 位于 `kvm-check/`。

```sh
D=/var/snap/docker/common/openkvm-compose-_eawt2qe
sudo docker compose --env-file "$D/.env" -f deploy/compose.yaml -f "$D/override.yaml" ps
sudo cat "$D/kvm-check/resources.json"
```

### 2026-12-04 CirrOS 首次正常关机复测

上次超时发生在来宾初始化期间。CirrOS 0.6.3 的 `/lib/cirros/ds/nocloud` 能找到卷标为 `cidata` 的光盘，但它用 `json2fstree` 解析 `meta-data`。旧版控制端写入 YAML 键值行，解析失败后，来宾按 `nocloud configdrive ec2` 的顺序继续探测，在本项目的 NAT 网络中反复等待 `169.254.169.254:80`。上次的连接跟踪记录了未收到回应的请求，同期来宾日志已记录 ACPI 电源按钮事件 `PWRF/00000080`。

控制端现在为每台新虚拟机挂载只读 NoCloud ISO，用 JSON 写入 `instance-id` 和 `local-hostname`。提供 SSH 公钥时，ISO 同时包含 CirrOS 读取的 `meta-data.public-keys.openkvm` 和 cloud-init 读取的 `user-data` 中的 `ssh_authorized_keys`。在原 Compose 项目中使用原环境文件和覆盖文件执行 `docker compose up -d --build --wait api` 即可部署。修复在生成新种子盘时生效，升级会保留已有实例的 ISO 和磁盘。

本次复用上节的 PostgreSQL 18、CirrOS 镜像和项目 NAT 网络。两次正式复测均通过 `POST P/servers` 创建全新实例，各配 1 vCPU、512 MiB 内存和 2 GiB 新系统盘。QMP 确认两台均启用 KVM。首次 SSH 登录后，立即核对来宾数据源、实例 UUID、主机名和 `acpid`，随后各发送一次 `POST P/servers/{id}/actions/shutdown`。API 均返回 `202`，轮询运行状态得到 `shut off`，宿主机独立确认 `shut off (shutdown)`。

| 创建参数 | 虚拟机 UUID | 创建到来宾验证完成 | 首次关机请求到确认 | 创建到关机确认 |
| --- | --- | ---: | ---: | ---: |
| 提供 SSH 公钥，仅用公钥登录 | `ee9d1af2-8882-471d-a8ae-7a25cbdb7ae2` | 16.44 秒 | 2.47 秒 | 18.90 秒 |
| 省略 SSH 公钥，使用镜像测试账号登录 | `ef572a78-c22b-4da0-8bb1-9fd6a1e25d6c` | 16.37 秒 | 2.74 秒 | 19.11 秒 |

从创建请求前到关机确认后，项目网桥 `virbr1` 分别捕获两台来宾发出的 44 帧。按来宾 MAC 核对，发往 `169.254.169.254` 的 IPv4 帧均为 0，抓包套接字丢包数均为 0。测试沿用原有 `clean-traffic` 过滤器，全程未添加防火墙规则。前后均保存了宿主机两套 iptables 后端的规则快照。

复核时，在运行中的 CirrOS 来宾执行 `cirros-query datasource` 和 `cirros-query dsmode`，应分别得到 `nocloud` 和 `local`。执行 `cirros-query get instance-id` 可与创建响应的 UUID 对照。在宿主机执行以下只读命令可查看本次计时、抓包和保留实例的关机原因。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/nocloud-first-boot
sudo cat "$R/key/events.jsonl" "$R/keyless/events.jsonl"
sudo ls -l "$R/key/first-boot.pcap" "$R/keyless/first-boot.pcap"
sudo virsh -c qemu:///system domstate ee9d1af2-8882-471d-a8ae-7a25cbdb7ae2 --reason
sudo virsh -c qemu:///system domstate ef572a78-c22b-4da0-8bb1-9fd6a1e25d6c --reason
```

现场还保留了探针调试实例 `a4d27921-feea-4409-a758-1103ca645ed1`。首次探针将没有行尾换行的实例 ID 与下一条命令的输出连读，修正采集命令后才开始表中的两次独立计时。调试实例也已通过 API 正常关机。三个域的系统盘、ISO、运行时 XML 和此次验收记录均已保留。

复用此 WSL 环境时还处理了一个独立的节点身份问题。libvirt 在没有可用 SMBIOS UUID 时会生成临时 UUID，WSL 重启后控制端因此把本地节点标为离线。核对原项目网络 UUID、磁盘和数据库中的镜像摘要后，在该测试宿主机的 `/etc/libvirt/libvirtd.conf` 将 `host_uuid` 固定为本节点已登记的 UUID，并重启 libvirtd。原配置保存在上述目录的 `libvirtd.conf.before`。为其他节点部署时应使用各自唯一且持久的宿主机标识。

### 2026-12-04 Web 管理台验收：公钥登录、首次关机和再次启动

在保留的 Compose 管理台中，用本机无头 Chrome 登录项目，打开“创建虚拟机”，选择 CirrOS 0.6.3 镜像和原项目 NAT 网络，在 SSH 公钥栏填入测试用 ED25519 公钥，创建 `cirros-web-key-check`。该实例 UUID 为 `6952d3a3-b122-41a3-ba18-c145c4ea3a77`，规格为 1 vCPU、512 MiB 内存、2 GiB 系统盘。Web 容器访问日志记录了浏览器提交的创建、正常关机和启动请求，三次均返回 HTTP `202`。

| 管理台操作 | 验收结果 |
| --- | --- |
| 创建并首次启动 | 管理台显示“运行中”。从宿主机仅用指定私钥以 `cirros` 登录，核对了来宾的 `authorized_keys`、实例 UUID 和 `nocloud/local` 数据源。QEMU 报告 KVM 已启用。 |
| 首次点击“正常关机” | 从操作到页面显示“已关机”耗时 3.46 秒。宿主机同期执行 `virsh domstate --reason` 得到 `shut off (shutdown)`。 |
| 点击“启动” | 从操作到页面显示“运行中”耗时 1.03 秒，宿主机报告 `running (booted)`。随后用同一私钥再次登录，严格校验了首次登录时保存的 SSH 主机密钥。 |

两次 SSH 登录均关闭口令认证和 SSH agent。来宾内核的 `boot_id` 从 `d7fcae43-3033-4b5d-b9e7-1aa4a3cf4d87` 变为 `5ed334b5-25a2-4c5a-8b2a-5b65e7a5c63b`，两次读到的实例 UUID 相同。该实例两次均使用 NAT 地址 `10.96.0.91` 和 MAC `02:69:52:d3:a3:b1`。

本轮 Web 操作结束时，新实例处于运行状态，原有三台测试实例处于关机状态。该新实例随后按下节记录通过 API 删除。四张页面截图、浏览器操作时间、Nginx 访问日志、两次来宾核验结果和域 XML 均保存在本机 WSL，可用下列命令复核。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/web-cirros-key
sudo cat "$R/events.jsonl" "$R/first.json" "$R/second.json"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 通过 API 正常关机并删除 Web 验收实例

本次仅删除 `cirros-web-key-check`（`6952d3a3-b122-41a3-ba18-c145c4ea3a77`）。操作前按项目、名称和 UUID 核对 API 记录与 libvirt 域，从运行中的域 XML 确认 `vda` 为该实例的 qcow2 系统盘、`hdc` 为种子 ISO，并核对了系统盘引用的 CirrOS 原镜像。

| 操作 | 验收结果 |
| --- | --- |
| `POST P/servers/{id}/actions/shutdown` | 返回 `202`。2.50 秒后 API 报告 `shut off`，宿主机确认 `shut off (shutdown)`，随后才提交删除。 |
| `DELETE P/servers/{id}` | 返回 `202`，随后实例详情返回 `404`，项目实例列表中已无该 UUID。libvirt 全部域清单及按原域名、UUID 的独立查询均确认该域已移除。 |
| 核对宿主机存储 | 域 XML 记录的 `objects/{id}.qcow2` 和 `objects/{id}.iso` 均已清理，目录中没有以该实例 UUID 开头的残留文件。 |

删除前后逐一比对了其余 9 个存储文件的 SHA-256、大小和 inode，结果全部一致。CirrOS 原镜像的 SHA-256 为 `809dc3e0e993cd8ec736e28d55b8356ccc4ee9051cad9ad1be66fad9a79470f1`，与 API 记录一致。项目 NAT 网络继续在 `virbr1` 上活动，网络配置一致，来宾连接数随关机从 1 降至 0。其余三台虚拟机的 API 记录、持久域定义和关机状态均一致。独立数据卷与上轮验收证据均已保留，Compose 的 Web、API 和 PostgreSQL 服务均健康。

关机结果、删除结果及前后清单在上节证据目录的 `api-delete/` 子目录中。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/web-cirros-key/api-delete
sudo cat "$R/shutdown.json" "$R/delete.json"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 通过 API 重新挂载数据卷并从 CirrOS 读回原标记

复用已关机的 `cirros-first-boot-key`（`ee9d1af2-8882-471d-a8ae-7a25cbdb7ae2`），将此前由另一台 CirrOS 写入测试标记的 1 GiB 数据卷 `compose-kvm-api-data`（`3a3369d2-4685-4359-a4a4-0512b3ab0243`）挂到该实例。表中 `S` 表示该项目下的实例路径 `/v1/projects/{project_id}/servers/{server_id}`。

| 操作 | 验收结果 |
| --- | --- |
| 关机时调用 `PUT S/volumes/{volume_id}`，随后调用 `POST S/actions/start` | 两次均返回 `202`。先确认实例回到 `ready`、`spec.volume_ids` 已含目标卷，再启动。持久域定义和运行中的域 XML 都把该卷的 qcow2 文件映射为 `vdb`。 |
| SSH 登录来宾并读取标记 | 使用保留的私钥和上次记录的 SSH 主机密钥，以 `cirros@10.96.0.205` 登录。核对实例 UUID 和 `/sys/block/vdb/serial`（`3a3369d246854359a4a4`）后，执行 `sudo -n dd if=/dev/vdb bs=512 skip=2048 count=1`。从 1 MiB 偏移读出的 512 字节全部为 `0x4b`，SHA-256 为 `c3590b52d8052264f69c860988c8f22eb3172762b84ec2afd9e914ef7357ec83`，与上次归档的 `guest-write.txt` 一致。 |
| 调用 `POST S/actions/shutdown`，确认后调用 `DELETE S/volumes/{volume_id}` | 两次均返回 `202`。正常关机耗时 2.54 秒，libvirt 确认为 `shut off (shutdown)`。卸载后实例的卷列表为空，持久域定义中已无 `vdb`，项目内其他实例也未引用该卷。 |

数据卷最终为 `ready`，独立卷文件的 inode 与整文件 SHA-256 在挂载前和卸载后一致。卸载后又从宿主机用只读 `qemu-io` 验证了同一位置的标记。三台测试虚拟机最终均已关机，镜像、网络和数据卷继续保留，Compose 三项服务均健康。

前后状态、各阶段的域 XML、SSH 读回的原始 512 字节以及操作时间保存在本机 WSL。可用以下命令复核。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/volume-reattach
sudo cat "$R/events.jsonl"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 通过 Web 管理台挂载、读回和卸载保留卷

本轮复用上节的 `cirros-first-boot-key` 和 1 GiB 数据卷 `compose-kvm-api-data`。在本机 Chrome 打开管理台的虚拟机详情页，确认页面显示“已关机”和“当前未挂载独立数据卷”，再选择目标卷。下表耗时从点击按钮计至页面显示对应结果。Web 容器访问日志中的四次操作均返回 HTTP `202`。

| 管理台操作 | 页面确认耗时 | 独立核验 |
| --- | ---: | --- |
| 点击“挂载卷” | 1.85 秒 | 卷列表出现目标 UUID。关机域定义中，`vdb` 指向该卷的 qcow2 文件。 |
| 点击“启动” | 1.57 秒 | libvirt 报告 `running (booted)`，运行中的域仍将该卷映射为 `vdb`。 |
| SSH 读回标记后点击“正常关机” | 3.86 秒 | libvirt 确认 `shut off (shutdown)`，此时数据卷仍挂在该实例上。 |
| 在目标卷所在行点击“卸载” | 1.89 秒 | 页面恢复为“当前未挂载独立数据卷”，API 的 `spec.volume_ids` 为空，全部保留域的持久定义均未引用该卷。 |

来宾运行期间，通过已有私钥登录 `cirros@10.96.0.205`，校验 SSH 主机密钥、实例 UUID 和 `/dev/vdb` 的序列号 `3a3369d246854359a4a4`。从 1 MiB 偏移只读取得 512 字节，全部为 `0x4b`，SHA-256 为 `c3590b52d8052264f69c860988c8f22eb3172762b84ec2afd9e914ef7357ec83`。读回数据与上节归档的原始文件逐字节一致。

卸载后该卷为 `ready`，卷文件的 inode 和整文件 SHA-256 与挂载前一致。三台虚拟机均已关机，镜像、网络和数据卷继续保留，Compose 三项服务均健康。五张页面截图、Web 访问日志、域 XML 和读回的原始数据均保存在本机 WSL，可用以下命令复核。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/web-volume-reattach
sudo cat "$R/browser.jsonl" "$R/events.jsonl"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 关机系统盘快照与克隆实例 SSH 验收

在 Web 管理台确认 `cirros-first-boot-key`（`ee9d1af2-8882-471d-a8ae-7a25cbdb7ae2`）已关机且没有挂载独立卷，点击“创建系统盘快照”。等新镜像到达 `ready` 后，在创建虚拟机表单中选择该快照、原项目 NAT 网络和本次新生成的 ED25519 公钥。Web 访问日志记录了创建快照和创建实例的两个请求，均返回 HTTP `202`。

| 验收项 | 核验结果 |
| --- | --- |
| 快照内容 | `cirros-first-boot-key-root-snapshot`（`9f8825e8-e26c-46ff-83da-61f02756016b`）的 `source_server_id` 指向源实例。宿主机确认镜像为 2 GiB 独立 raw 文件，SHA-256 与 API 一致。用 `qemu-img compare` 比对关机源系统盘与快照，两者的虚拟磁盘内容一致。 |
| 克隆启动 | `cirros-snapshot-clone`（`8d47a628-e025-4628-a2a8-085dc7c21565`）使用 1 vCPU、512 MiB 内存和 2 GiB 新系统盘。管理台显示运行中，QEMU 确认 KVM 已启用。运行域 XML 显示新实例自己的 qcow2 系统盘以该快照为后备文件，并挂载自己的种子 ISO。 |
| 密钥登录 | 仅用新私钥登录 `cirros@10.96.0.154` 成功。来宾报告主机名 `vm-8d47a628`、本地 `nocloud` 数据源及与新实例一致的 UUID。 |

此次验收时，CirrOS 克隆继承了源来宾 `authorized_keys` 中的原公钥，两把私钥当时均能登录。后续分别验证了新克隆的公钥隔离，并对这台旧克隆做了在线修复，结果见下文。

验收后保留快照、新实例和专用测试密钥，新实例继续运行。源实例和另外两台虚拟机保持关机，源系统盘及原独立数据卷的整文件 SHA-256 与验收前一致。Web、API 和 PostgreSQL 均健康。以下命令可在本机 WSL 中复核验收结果及登录克隆。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/cirros-snapshot-clone
sudo cat "$R/result.json" "$R/inherited-key.json"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
sudo ssh -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$R/known_hosts" -i "$R/clone-key" cirros@10.96.0.154
```

### 2026-12-04 快照克隆的 SSH 公钥隔离复测

CirrOS 0.6.3 的 `ssh-add-key --replace` 先删除与待注入公钥匹配的行，再追加新公钥，其他授权行会保留。修复后，控制端在首次启动前离线清理新 qcow2 写层中 `/root/.ssh/` 和 `/home/*/.ssh/` 下的 `authorized_keys`、`authorized_keys2`。清理失败会终止创建。Compose API 镜像已包含 `virt-customize` 和 libguestfs 所用内核；复用原 Compose 配置执行 `docker compose up -d --build --wait api` 可部署。此流程在创建新克隆时执行，已有克隆保留其当前授权配置。

复用上节快照 `9f8825e8-e26c-46ff-83da-61f02756016b`，通过 API 新建 `cirros-snapshot-clean-keys`（`dc71c6f3-9006-4a18-8f1f-0de6a41f0f04`）并提供全新的 ED25519 公钥。QEMU 确认 KVM 已启用，运行域的后备文件指向原快照。所有登录探针均对同一 NAT 地址 `10.96.0.251` 和用户 `cirros` 执行，只允许公钥认证，每次只指定一把私钥。

| 登录顺序 | 实测结果 |
| --- | --- |
| 新私钥 | 登录成功，读到新实例的 UUID。来宾 `cirros` 与 `root` 的授权文件各只有新公钥条目。 |
| 源实例原私钥 | 客户端日志确认已提交源公钥，服务端返回 `Permission denied`，SSH 退出码为 `255`。 |
| 再次使用新私钥 | 校验同一 SSH 主机密钥后再次登录成功，读到相同的实例 UUID。 |

验收前后，源实例保持 `shut off (shutdown)`，API 记录和持久域 XML 一致。源系统盘、种子 ISO 和原快照的 inode、大小、修改时间和 SHA-256 均一致。原快照的 SHA-256 为 `4ee4fcd5593ce73526a27e16f478f9511216ab6f28b0fcce7f1feedde156870a`。本次新克隆保持运行，旧克隆、源实例、原快照及专用测试密钥均已保留。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/snapshot-clean-keys
sudo cat "$R/ssh-result.json"
sudo cmp "$R/before.json" "$R/after.json"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 在线修复旧克隆 cirros-snapshot-clone 的 SSH 授权

通过旧克隆自己的私钥连接 `cirros@10.96.0.154`，校验已归档的 SSH 主机密钥，并核对来宾实例 ID 为 `8d47a628-e025-4628-a2a8-085dc7c21565`。修复前，两把私钥均可登录该实例的 `cirros` 账号。`/home/cirros/.ssh/authorized_keys` 和 `/root/.ssh/authorized_keys` 中各有一条克隆公钥和一条源公钥。

在这两份文件中按公钥算法和密钥内容精确匹配，各移除一条源公钥。克隆公钥所在的原始行逐字节保留，包括 root 条目的命令限制。两份文件均保留原属主、属组和 `0600` 权限，整个过程在来宾运行期间完成。

| 修复后的独立 SSH 连接 | 结果 |
| --- | --- |
| 克隆私钥登录 `cirros` | 在拒绝测试前后各成功登录一次，两次均读到旧克隆的实例 UUID。 |
| 源实例私钥分别登录 `cirros` 和 `root` | 客户端均确认已提交源公钥；两次均收到 `Permission denied`，退出码为 `255`。 |

每次连接均校验相同的主机密钥，只指定一把私钥，并禁用 SSH agent、连接复用和口令认证。源实例 `cirros-first-boot-key` 保持正常关机状态，修复前后其 API 记录、持久域 XML、系统盘和种子 ISO 核对一致。原快照 `9f8825e8-e26c-46ff-83da-61f02756016b` 的 API 记录及文件属性一致，SHA-256 仍为 `4ee4fcd5593ce73526a27e16f478f9511216ab6f28b0fcce7f1feedde156870a`。旧克隆继续运行，其余测试资源保留。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/old-clone-ssh-repair
sudo cat "$R/before.json" "$R/after.json"
sudo cmp "$R/source-before.json" "$R/source-after.json"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 旧克隆关机再启动后的 SSH 授权复测

对 `cirros-snapshot-clone`（`8d47a628-e025-4628-a2a8-085dc7c21565`）调用 API 的 `actions/shutdown`。2.53 秒后，API 和 libvirt 分别确认 `shut off` 和 `shut off (shutdown)`。随后调用 `actions/start`，0.28 秒后确认域为 `running (booted)`；两次请求均返回 HTTP `202`。SSH 就绪后读到同一实例 UUID，来宾内核的 `boot_id` 已从 `c201cedc-578a-43f6-9d1b-8c90792f77b2` 变为 `7c8ddf7d-ba7e-4590-975d-26e130c8fb61`。

在同一地址 `10.96.0.154` 上依次建立四个独立 SSH 连接。每次严格校验已归档的主机密钥，只提交指定公钥，禁用连接复用、SSH agent 和口令认证。

| 私钥 | 来宾账号 | 重新启动后的结果 |
| --- | --- | --- |
| 克隆私钥 | `cirros` | 第一次登录成功并读到旧克隆 UUID；两次拒绝测试后再次登录也成功。 |
| 源私钥 | `cirros` | 已提交源公钥，服务端返回 `Permission denied`，SSH 退出码为 `255`。 |
| 源私钥 | `root` | 已提交源公钥，服务端返回 `Permission denied`，SSH 退出码为 `255`。 |

关机前和再次启动后，两份 `authorized_keys` 的 SHA-256、属主、属组及 `0600` 权限一致，各含一条克隆公钥，均无源公钥。验收结束时旧克隆保持运行，其余四个域的电源状态与验收前一致，源实例及原快照的前后核验一致。测试资源继续保留。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/old-clone-ssh-repair/power-cycle
sudo cat "$R/events.jsonl"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 省略 SSH 公钥的 CirrOS 快照克隆验收

复用保留的 Compose 和 KVM 环境，通过 `POST P/servers` 从原快照 `9f8825e8-e26c-46ff-83da-61f02756016b` 创建 `cirros-snapshot-keyless`。请求省略 `spec.ssh_public_key`，使用 1 vCPU、512 MiB 内存、2 GiB 系统盘和原项目 NAT 网络。API 返回 `202`，随后实例到达 `ready`。运行域 XML 确认系统盘以该快照为后备文件，QEMU 确认启用了 KVM。

| 核验项 | 实测结果 |
| --- | --- |
| 来宾启动 | 使用 CirrOS 测试账号口令登录 `10.96.0.50`。来宾报告本地 NoCloud 数据源，实例 ID 为 `de0cc812-c406-43ba-ad2f-0df22782d7df`，与 API 和 libvirt 一致。 |
| 源私钥登录 | 分别对 `cirros` 和 `root` 新建 SSH 连接，校验同一主机密钥，禁用口令认证、SSH agent 和连接复用。客户端日志确认两次均提交了源公钥（指纹 `SHA256:L4I8490hV6Oqp2kWFXJZadYR+m/Tp40KdyGLyN3qIgE`），服务端均返回 `Permission denied`，退出码均为 `255`。 |
| 账号授权文件 | 通过独立的口令会话提权到 root，逐项检查 `/home/cirros/.ssh/` 和 `/root/.ssh/`。两个目录下的 `authorized_keys` 和 `authorized_keys2` 文件均不存在。 |

新实例保留在运行状态。原有五台虚拟机的电源状态与验收前一致；源实例的系统盘、种子盘和原快照的校验值也与验收前一致。请求、域 XML 和核验结果已归档，可在本机 WSL 中复查。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/snapshot-keyless-acceptance
sudo cat "$R/request.json" "$R/result.json"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 无公钥快照克隆关机再启动后的 SSH 复测

本次复用上节的 `cirros-snapshot-keyless`（`de0cc812-c406-43ba-ad2f-0df22782d7df`）。通过 API 提交正常关机请求，2.49 秒后 API 报告 `shut off`，libvirt 确认 `shut off (shutdown)`。随后提交启动请求，0.26 秒后确认域为 `running (booted)`。待来宾 SSH 就绪后，读到同一实例 UUID，内核 `boot_id` 从 `22d27ed4-b803-4b82-88c9-f88e33779f99` 变为 `9c91e564-62fc-4429-ad61-0d94b5b3611c`。

在关机前和再次启动后，都对 `10.96.0.50` 执行了以下检查，使用首次验收记录的 SSH 主机密钥确认来宾身份。

| 核验项 | 两次观测结果 |
| --- | --- |
| 源私钥登录 `cirros` 和 `root` | 分别建立独立连接，只允许公钥认证。客户端日志确认已提交源公钥，两个账号均返回 `Permission denied`，退出码均为 `255`。 |
| 检查授权文件 | 用 CirrOS 测试账号口令登录并提权到 root。在 `/home/cirros/.ssh/` 和 `/root/.ssh/` 下逐项确认 `authorized_keys` 和 `authorized_keys2` 均不存在，四个路径也均无悬空符号链接。 |

验收结束后实例保持运行。其余五台虚拟机的电源状态，以及源系统盘、种子盘和原快照的校验值，均与验收前一致。现场记录可在本机 WSL 中复核。

```sh
R=/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/snapshot-keyless-acceptance/power-cycle
sudo cat "$R/events.jsonl" "$R/after/result.json"
sudo sh -c 'cd "$1" && sha256sum -c SHA256SUMS' sh "$R"
```

### 2026-12-04 管理台发布及无公钥快照创建

保留环境已单独更新 Web 服务。浏览器实际 POST 省略了 `ssh_public_key`，新 CirrOS `cirros-web-release-keyless` 已在 KVM 上启动并保留。新旧管理台在桌面与手机视口的 14 组截图和布局数据一致。验收记录包含镜像上传中断重试、项目隔离、真实 OVN 流量、证据位置以及仍需双节点联调的项目。[发布与收尾验收清单](../docs/acceptance/2026-12-04-web-release.md)

## 数据与升级

- PostgreSQL 18 数据保存在 `pgdata` 命名卷，挂载点为 `/var/lib/postgresql`。首次初始化会创建独立的 `openkvm` 登录角色，并以它作为所有者执行 [service/init.sql](../service/init.sql)。`OPENKVM_DATA_DIR` 对应宿主机 bind mount，两端使用同一绝对路径，镜像和卷位于其中的 `objects/`。多节点共享存储应在启动 Compose 前完成挂载。
- 常规停止使用 `docker compose stop` 或 `docker compose down`。保留项目名称以便重新挂载同一命名卷。`docker compose down -v` 会删除数据库卷。
- 初始化脚本仅在空数据库卷首次启动时自动执行。已有部署升级时，先备份数据库和磁盘并停止 Web 与 API，然后在数据库容器中执行下面的命令，再用 `docker compose up -d --build --wait` 启动。修改已有应用数据库密码时，应先用 `psql` 的 `\password openkvm` 更新角色凭据，再同步 `.env` 并重建容器。

  ```sh
  docker compose stop web api
  docker compose exec -T db sh -ec 'PGPASSWORD="$OPENKVM_DB_PASSWORD" exec psql -X -v ON_ERROR_STOP=1 -U openkvm -d openkvm -f /opt/openkvm/init.sql'
  ```

## 从 bbolt 切换

正常停止旧控制端，备份其 `openkvm.db`。把 `OPENKVM_DATA_DIR` 设置为原数据目录，保留磁盘绝对路径。在全新数据库卷上先启动数据库，再调用镜像内置的离线迁移命令。以下命令从 `deploy/` 执行。

```sh
docker compose up -d --wait db
docker compose build api
docker compose run --rm --no-deps --entrypoint sh api -ec 'exec openkvm-migrate -source "$OPENKVM_DATA_DIR/openkvm.db"'
docker compose up -d --build --wait
```

迁移成功后可复用原项目 ID 和仍有效的令牌。数据核对、备份和回退步骤见 [PostgreSQL 部署与迁移](../docs/postgresql.md)。

## 远程节点和 OVN

- 注册远程节点时，在宿主机准备专用 SSH 配置目录，放入用于访问节点的私钥、已核验的 `known_hosts` 和需要的 SSH 别名。设置 `OPENKVM_SSH_DIR` 为该目录的绝对路径，私钥权限设为 `0600`。将 `COMPOSE_FILE=compose.yaml:compose.ssh.yaml` 写入 `.env` 并重新执行启动命令。通过 `docker compose exec api virsh -c 'qemu+ssh://operator@compute-b/system?no_tty=1' nodeinfo` 验证访问。
- 启用跨宿主机网络时，先在宿主机配置 OVS 与 OVN，确认 `/run/openvswitch` 和 `/run/ovn` 中的服务套接字可用。将 `COMPOSE_FILE=compose.yaml:compose.ovn.yaml` 写入 `.env`。同时使用 SSH 时追加 `:compose.ssh.yaml`。OVN 配置把这两个目录挂载给 API，并授予 `NET_ADMIN` 以便在本地节点处理迁移时的网络规则。可在 `.env` 中进一步设置浮动 IP 地址池、网关节点和上联探测参数。[OVN 与外网配置示例](../docs/operations.md#跨宿主机项目网络)
- 使用 `compose.ovn.yaml` 时，`.env` 中的 `OPENKVM_OVN_MIGRATION_MULTIFD` 和 `OPENKVM_OVN_UDP_RECOVERY` 分别控制并行内存传输和 UDP 恢复，两项默认均为 `false`。启用 UDP 恢复前，在参与迁移的节点上安装 TC BPF 对象和 helper。若 `local` 节点参与，在 API 容器内也要能以原路径执行 `/usr/local/lib/openkvm/udp-recovery/node-helper`、读取同目录的 `pacing.bpf.o`、写入 `/run/openkvm-udp-recovery` 并加载 TC BPF。通过本地 Compose 覆盖文件提供相应挂载和内核权限，配置就绪后设置开关并重建 API 容器。[宿主机安装步骤](../docs/operations.md#虚拟机迁移)
- 源节点可另行安装 `source-watch`、`watch-rx` 和 `rx-stop.bpf.o`，通过源 vhost-net 的 RX 解绑提前通知目标。SSH 节点在宿主机执行。API 容器作为本地源节点时，观察程序需要看到实际的 QEMU 进程、可执行文件及相应的 libvirt PID 文件。标准 Compose 配置使用已有的 libvirt/QEMU 通知回退。控制端日志按迁移 ID 记录本次发送信号的路径。[支持条件及构建命令](../docs/operations.md#虚拟机迁移)
