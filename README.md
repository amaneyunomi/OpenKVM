# OpenKVM

## 项目介绍

OpenKVM 是独立运行的 KVM 虚拟化管理平台。它通过 libvirt 管理 Linux x86-64 宿主机，提供 React Web 管理台和 Go REST API。单节点可使用本地磁盘和 libvirt NAT，多节点可使用共享存储和 OVN 网络。[HTTP API 文档](docs/api.md)

## 主要功能

- **虚拟机与调度**：注册宿主机、查看可用资源、自动选择节点，管理虚拟机电源状态，支持关机迁移和在线热迁移。
- **镜像与存储**：上传和下载镜像、挂载和卸载数据卷、创建系统盘快照，并从快照克隆虚拟机。
- **网络与安全**：按项目隔离跨宿主机网络，配置安全组和浮动 IP，支持网关故障切换、告警及 Webhook 通知。
- **用户与项目**：管理账号、项目成员和资源配额。

已验证的功能及双物理机复核范围见[交付与验收清单](docs/final-delivery.md)。

## 部署方法

在已启用 KVM 的 Linux amd64 宿主机上安装 Docker Compose 和 libvirt，确认 `virsh -c qemu:///system nodeinfo` 能返回节点信息。从仓库根目录执行：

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

`dist/` 包含后端服务和数据迁移工具，`web/dist/` 包含前端静态文件。开发与测试可参阅[开发指南](docs/development.md)、[前端开发交接](docs/frontend-handoff.md)和[前端 Agent 任务书](docs/frontend-agent-handoff.md)。
