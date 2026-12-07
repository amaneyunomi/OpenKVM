# OpenKVM

## 项目介绍

OpenKVM 是独立运行的 KVM 虚拟化管理平台。它通过 libvirt 管理 Linux x86-64 宿主机，提供 React Web 管理台和 Go REST API。单节点可使用本地磁盘和 libvirt NAT，多节点可使用共享存储和 OVN 网络。[HTTP API 文档](docs/api.md)

## 主要功能

- **虚拟机与调度**：注册宿主机、查看可用资源、自动选择节点，管理虚拟机电源状态，支持关机迁移和在线热迁移。
- **镜像与存储**：支持上传 ISO、RAW、QCOW2、VHDX 和 VMDK。在 Web 管理台通过 noVNC 安装操作系统，关机后可将系统盘封装为可下载、可克隆的磁盘镜像。支持独立数据卷挂载与卸载。[镜像与安装指南](docs/images.md)
- **网络与安全**：按项目隔离跨宿主机网络，配置安全组和浮动 IP，支持网关故障切换、告警及 Webhook 通知。
- **用户与项目**：管理账号、项目成员和资源配额。



## 部署方法

### 推荐：使用 systemd 一键部署

在支持硬件虚拟化且启用 systemd 的 Linux amd64 宿主机上，从仓库根目录执行以下命令。部署脚本面向 Ubuntu 24.04、26.04 和 Debian 12、13，会自动检测 CPU 虚拟化条件并尝试加载 KVM 内核模块（`kvm` / `kvm_intel` / `kvm_amd`、`tun`、`vhost_net`），自动安装并校验 libvirt/QEMU 运行环境、Nginx 和 PostgreSQL 18，再构建并启动前后端服务。

```sh
# 可选：仅检测当前宿主机是否满足虚拟化条件（不修改系统）
bash deploy/install-systemd.sh --check

# 一键检测虚拟化条件、安装 libvirt/QEMU 等运行环境并部署 OpenKVM
sudo bash deploy/install-systemd.sh
curl -fsS http://127.0.0.1:8088/healthz
```

健康检查返回 `{"status":"up"}` 后，在宿主机打开 `http://127.0.0.1:8088`，使用初始账号 `admin`、密码 `admin` 登录，在「账号与密码」中改密。若仅需为 Docker Compose 宿主机或远端计算节点自动检查虚拟化并安装配置 libvirt/QEMU 运行环境，可执行 `sudo bash deploy/install-systemd.sh --virt-only`。首次安装时，可通过 `OPENKVM_WEB_PORT` 和 `OPENKVM_API_PORT` 指定空闲端口。远程访问、端口示例和 HTTPS 配置见[原生部署运维说明](docs/operations.md#systemd-一键部署)。

#### 卸载原生部署

默认卸载会移除 OpenKVM API 服务、管理台站点和构建版本，保留数据库、配置和虚拟机磁盘。重新运行部署脚本即可恢复管理台。

```sh
sudo bash deploy/uninstall-systemd.sh
```

**永久清理**会额外删除专用数据库 `openkvm_native`、同名角色、安装器生成的配置和构建缓存。先备份数据，通过管理台或 API 删除托管资源，再移走剩余磁盘文件、卸载共享存储挂载，最后执行：

```sh
sudo bash deploy/uninstall-systemd.sh --purge
```

两种方式都保留系统 Nginx、PostgreSQL 和 libvirt 软件包。[卸载说明](docs/operations.md#卸载-systemd-部署)

### 备选：使用 Docker Compose 部署

在已启用 KVM 的 Linux amd64 宿主机上安装 Docker Compose 和 libvirt（Ubuntu 24.04/26.04 或 Debian 12/13 可直接执行 `sudo bash deploy/install-systemd.sh --virt-only` 自动检查虚拟化条件并安装校验 libvirt/QEMU 运行环境），确认 `virsh -c qemu:///system nodeinfo` 能返回节点信息。从仓库根目录执行：

```sh
cd deploy
sudo install -d -m 0711 /var/lib/openkvm /var/lib/openkvm/objects
(umask 077 && cp -n .env.example .env)
```

在 `.env` 中为 `POSTGRES_PASSWORD` 和 `OPENKVM_DB_PASSWORD` 分别设置独立密码，然后启动 Web、API 和 PostgreSQL 18：

```sh
docker compose up -d --build --wait
curl -fsS http://127.0.0.1:8088/healthz
```

在宿主机打开 `http://127.0.0.1:8088`，使用初始账号 `admin`、密码 `admin` 登录。首次登录后可在「账号与密码」中改密。HTTPS 配置、多节点部署和数据库迁移见[运维指南](docs/operations.md)与[PostgreSQL 部署与迁移](docs/postgresql.md)。

## 构建方法

在安装了 Go 1.27 和 Node.js 24 的 Linux amd64 环境中，从仓库根目录执行：

```sh
mkdir -p dist
go -C service build -trimpath -o ../dist/ ./cmd/openkvm ./cmd/openkvm-migrate
(cd web && npm ci && npm run build)
```

`dist/` 包含后端服务和数据迁移工具，`web/dist/` 包含前端静态文件。开发与测试可参阅[开发指南](docs/development.md)。
