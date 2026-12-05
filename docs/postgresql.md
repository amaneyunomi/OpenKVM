# PostgreSQL 18 部署与 bbolt 迁移

控制端读取 `OPENKVM_DATABASE_URL` 选择元数据存储。设置后，用户、会话、配额、资源归属、迁移任务、网关和 Webhook 投递写入数据库的 `openkvm` schema。留空时使用 `$OPENKVM_DATA_DIR/openkvm.db`。两种部署均使用一个活动控制端。镜像、卷和虚拟机磁盘继续使用原绝对路径下的 `objects/`。

## 初始化数据库

进入仓库的 `service/` 目录后执行下列命令。Go 模块和 `init.sql` 均位于该目录。容器部署见 [Compose 指南](../deploy/README.md)。

```sh
go build -o openkvm ./cmd/openkvm
go build -o openkvm-migrate ./cmd/openkvm-migrate
```

以下示例假定 PostgreSQL 18 与控制端同机，服务操作系统账号和数据库登录角色均为 `openkvm`，本地 Unix 套接字使用 peer 认证。用 PostgreSQL 管理员执行一次角色和数据库创建，再以数据库所有者运行初始化脚本。

```sh
sudo -u postgres createuser openkvm
sudo -u postgres createdb --owner=openkvm openkvm
sudo -u openkvm psql -X -v ON_ERROR_STOP=1 -d openkvm < init.sql
```

共享给服务启动环境的配置示例为

```sh
export OPENKVM_DATABASE_URL='postgresql://openkvm@/openkvm?host=/var/run/postgresql&sslmode=disable'
export OPENKVM_DATA_DIR=/var/lib/openkvm
```

远程 PostgreSQL 可使用 `postgresql://openkvm@db.example.org/openkvm?sslmode=verify-full&sslrootcert=/etc/openkvm/db-ca.pem`，通过运行服务账号的权限为 `0600` 的 `.pgpass` 提供密码。使用能保留会话的直连或会话级连接池。控制端持有数据库会话级互斥锁，事务级连接池无法保证锁和后续操作在同一个数据库会话中。控制端一旦无法在固定会话上开启事务，会停止 worker 并退出。数据库恢复后，由服务管理器或运维人员重启控制端以重新获得锁。

首次部署使用 `admin_username` 和 `admin_password` 创建管理员，默认均为 `admin`，服务沿用初始化脚本生成的默认项目。已有第 1 或第 2 版 schema 的安装，在启动新版服务前重新执行同一份 `init.sql` 即可升级到第 3 版。可用 `SELECT max(version) FROM openkvm.schema_versions` 验证版本。独立运行角色所需权限为数据库 `CONNECT`、schema `USAGE`、各业务表的 `SELECT/INSERT/UPDATE/DELETE`、版本表的 `SELECT` 和事件序列的 `USAGE`。建表、升级和离线迁移使用 schema 与表的所有者账号。

## 从现有 bbolt 切换

1. 安排维护窗口。停止接收写请求，等待在途宿主机操作完成，正常停止旧控制端，并禁用维护期间的自动拉起。记录当前项目、资源 ID 和关键任务状态。备份停止后的 `openkvm.db`，并按现有存储方案备份磁盘数据。
2. 使用上面的步骤准备专用目标库，运行 `init.sql`，保留初始的 `local` 和 `default` 记录。迁移时由源数据提供管理员，把目标库首次启动安排在导入之后。若已在目标库创建账号、修改默认配额或写入业务数据，工具会退出并说明原因。
3. 在能读取源文件的账号下设置目标连接，执行离线导入。

   ```sh
   ./openkvm-migrate -source /var/lib/openkvm/openkvm.db
   ```

   看到 `OpenKVM metadata migration committed.` 后核对目标记录。命令只读打开源文件，使用单个 SQL 事务替换占位项目、导入数据并恢复事件编号。遇到约束冲突、损坏记录或正在运行的控制端，命令返回非零状态。修正失败原因后可向此次未提交的目标库重试。

   ```sql
   SELECT id, name FROM openkvm.projects ORDER BY name;
   SELECT project_id, kind, count(*) FROM openkvm.resources GROUP BY project_id, kind;
   SELECT count(*) AS sessions FROM openkvm.sessions;
   SELECT state, count(*) FROM openkvm.webhook_deliveries GROUP BY state;
   SELECT max(id) AS latest_event FROM openkvm.gateway_events;
   ```

4. 将 `OPENKVM_DATABASE_URL` 写入控制端服务环境，沿用原 `OPENKVM_DATA_DIR`、节点和 OVN 配置，启动一个控制端。用已有账号登录或复用未到期令牌，通过 `GET /v1/projects` 和项目的 `servers` 列表核对项目 ID、节点归属和网卡信息。原有待办任务随 worker 恢复。正在投递的 Webhook 保留原租约，到期后可以使用同一幂等键重试。
5. 导入失败且新控制端尚未启动时，可以恢复旧配置并用原 bbolt 文件启动。新控制端启动后，worker 即可推进任务。此时若需回退，应先停写、停服务，核对新增元数据和宿主机变更，按一致的备份恢复。旧 bbolt 文件只代表切换时刻。

常规备份可通过 `pg_dump -Fc -d openkvm -f openkvm.dump` 保存数据库，另行备份 `objects/`。恢复到同一业务时点需协调数据库、磁盘和宿主机状态。PostgreSQL 普通时间列精确到微秒。网关事件额外保存不足一微秒的部分，以便重试时重建原 Webhook 负载。

## 运行 PostgreSQL 集成测试

准备一个 PostgreSQL 18 测试实例和有 `CREATEDB` 权限的测试账号。以下示例使用本地套接字和 peer 认证。测试在随机命名的独立数据库运行 `service/init.sql`，结束后删除本次创建的库。

```sh
export OPENKVM_TEST_POSTGRES_URL='postgresql://openkvm_test@/postgres?host=/var/run/postgresql&sslmode=disable'
go test -count=1 ./...
unset OPENKVM_TEST_POSTGRES_URL
go test -count=1 ./...
```

第一轮把控制面 HTTP、worker 恢复和 Webhook 测试接入真正的 PostgreSQL，并运行 bbolt 导入、回滚和互斥测试。第二轮验证默认 bbolt 路径。控制面回归在宿主机命令边界使用测试驱动。
