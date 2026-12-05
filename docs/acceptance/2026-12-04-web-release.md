# 2026-12-04 管理台发布与 KVM 验收

20:13（香港时间），通过保留环境的管理台用原系统盘快照创建了 `cirros-web-release-keyless`。浏览器发出的 JSON 省略了 `ssh_public_key`。来宾已在 KVM 上启动，验收结束时仍在运行。

## 发布与页面对照

复用 Compose 项目 `openkvm-compose-check-eawt2qe`，入口为 `http://127.0.0.1:49455`。使用原有环境文件及 override 执行 `docker compose build web` 和 `docker compose up -d --no-deps --no-build --wait web`。Web 镜像 ID 从 `68b4ad326bc5` 更新为 `94df110c3732`。API、PostgreSQL 的容器 ID 与镜像 ID 均与发布前相同，最终三个服务均为 `healthy`。

在创建任何新资源之前，用同一版本 Chrome 158.0.8127.108、同一管理员账号和同一份项目数据采集发布前后画面。两个视口分别为 1440 × 1000 和 390 × 844，DPR 均为 1。

| 对照项 | 实测结果 |
| --- | --- |
| 登录页、虚拟机列表、填写后的创建弹窗、镜像、网络、卷、安全组 | 每个视口 7 组，共 14 组可见视口 PNG，逐组文件哈希相同 |
| 标题、导航、表格、按钮与表单控件 | 两个视口各采集 113 项可见元素，逐项对比位置、尺寸、字体、前景色和背景色，全部相同 |
| Nginx 实际提供的静态文件 | JS 从 `index-DMhR5dHP.js` 更新为 `index-B5JHczYo.js`。两版 CSS 的 SHA-256 均为 `17c4f5053d5b3fd22c1b810265e610bd0e0ac4e1c17736e4da5cb697ddd6e08b` |

## 浏览器请求与来宾启动

在创建弹窗选择已有快照 `cirros-first-boot-key-root-snapshot` 和项目 NAT 网络，SSH 公钥输入框留空。以下内容取自 Chrome 记录的实际请求体，按原字段排版。

```http
POST /v1/projects/054702ff-0f55-42ac-96a4-66c8fade1f3d/servers
Content-Type: application/json

{
  "name": "cirros-web-release-keyless",
  "spec": {
    "image_id": "9f8825e8-e26c-46ff-83da-61f02756016b",
    "network_id": "14865ffd-e0b4-490f-8355-8929ded8da6f",
    "vcpus": 1,
    "memory_mib": 512,
    "disk_gib": 2
  }
}
```

浏览器将完整请求体解析后与上面的对象逐字段比较。服务返回 `202` 和新实例 UUID `6f434e94-1cd7-4d07-b8de-a4c9fd243950`。Nginx 访问日志在 12:13:28 UTC 记录了同一路径和响应码。

| 检查 | 观测 |
| --- | --- |
| 启动与磁盘 | 管理台显示运行中，API 为 `ready/running`，libvirt 为 `running`，QMP 返回 `present=true, enabled=true`。域 XML 中系统盘 backing file 指向原快照，种子盘指向新 UUID 对应的 ISO |
| 来宾身份 | DHCP 地址 `10.96.0.218`，MAC `02:6f:43:4e:94:1c`。经 SSH 密码登录，在来宾内读到与新 UUID 相同的 instance-id、`nocloud/local` 及启动 ID `021cc238-22ac-4391-b3cd-581a55f73d1a` |
| SSH 授权 | 仅允许公钥认证时，向 `cirros` 和 `root` 提交源私钥均被拒绝，退出码均为 255。再用来宾 root 权限检查两个账号的 `authorized_keys` 和 `authorized_keys2`，四个文件均不存在 |
| 源资源与其他域 | 源实例及快照的文件校验、API 记录、源域 XML 和电源状态与发布前一致；原有六个 libvirt 域的 UUID、状态及原因均与基线一致 |

## 本次补验

| 范围 | 实际操作和结果 |
| --- | --- |
| 镜像中断、重传、下载 | 普通成员通过管理台登记 117,440,512 字节的 CirrOS raw，浏览器显示已发送 816 KiB 时点击取消，镜像回到 `awaiting_upload`。使用同一 ID `bafc0ebf-ac6a-4c65-9fb1-6c1e5d6df8de` 重传，Nginx 分别记录中断请求 400、重传 200。API 回读为 `ready`，管理台下载、原文件和服务端 SHA-256 均为 `809dc3e0e993cd8ec736e28d55b8356ccc4ee9051cad9ad1be66fad9a79470f1`。带认证的 Range 读取返回 206，首 1024 字节与原文件相同 |
| 创建网络与卷 | 浏览器默认网络 POST 仅含 `name`；卷 POST 含 `name` 和 `spec.disk_gib: 1`。两项均返回 202 并就绪。测试项目的卷配额为 1，第二次创建返回 409，弹窗显示服务端的 `project quota exceeded` |
| 成员隔离、项目切换与会话 | 专用普通成员只加入两个测试项目。管理员菜单不可见，查询节点返回 403，查询保留虚拟机所在项目返回 404。延迟项目 A 的真实卷列表响应后切换到空项目 B，释放旧响应后页面仍为空，再切回 A 能看到原卷。注销返回 204，旧令牌返回 401。另行撤销浏览器当前会话后刷新页面，管理台收到 401、清除令牌并返回登录页 |
| 管理员读路径 | 从浏览器打开节点、网关、用户和项目管理页。宿主、节点、网关、告警、事件、Webhook 配置和投递查询均返回 200。保留环境只注册 `local`，网关页正确显示未配置候选列表 |
| 安全组与浮动 IP | 保留的 NAT 环境中，TCP、UDP 各自只填起始端口均在表单内拦截，发出 0 个 POST。完整端口范围提交后，服务返回 503，原因为未配置 OVN 北向库。另用**同一 Web 镜像**、独立控制端及私有 OVN NB/SB 实测成功路径：创建入站 TCP 22 规则，再替换为出站 UDP 53–54，两个请求均返回 202，回读就绪；北向 ACL 中出现新范围，原 TCP 22 规则已移除。通过管理台成功分配并保留浮动 IP `198.51.100.96`（201） |
| OVN 数据面与网关故障 | 在隔离的 Linux 网络命名空间内运行 `TestOVNLogicalFlows`，同时启用 `OPENKVM_TEST_OVN=1` 和 `OPENKVM_TEST_OVN_DATAPLANE=1`，75.73 秒通过。覆盖跨节点实际流量、浮动 IP、入出站安全组、上联断开与上游不可达引起的切换、恢复回切、事件原因和 Webhook 接收 |
| 构建与回归 | 前端 16 个测试全部通过，TypeScript 和 Vite 生产构建通过。Go 1.27.4 的依赖校验、全量构建、vet 和默认存储测试通过。另在 PostgreSQL 18.7 独立测试库运行 store、controlplane 两个包（分别 6、28 个顶层测试），Linux libvirt 包 19 个顶层测试通过 |

## 收尾前仍需复核

| 项目 | 已有证据 | 剩余条件与验收点 |
| --- | --- | --- |
| 通过新版管理台执行冷迁、热迁与浮动 IP 绑定/解绑 | 后端在同机两个隔离 KVM 节点完成过真实迁移与实际流量验证，Vitest 覆盖迁移中刷新和回滚展示。[双节点 KVM 验收](2026-12-03-kvm.md) | 本次保留的 Compose 只有一个 NAT 计算节点。仍需在有共享存储、两个 KVM/OVN chassis 的控制端上，用浏览器发起并刷新跟踪迁移，核对归属及原浮动 IP 上的放行与拒绝流量 |
| 双物理机的高负载及故障表现 | 隔离节点有逐包对照和长短 TCP 连接记录，本次另有命名空间网关故障流量实测。[TCP、UDP 复测](2026-12-04-http-replay.md) | 两台独立物理机、真实网卡及上游设备上，复核隧道和多队列延迟、高脏页预复制、长时间丢包/重复/乱序、物理上联故障和回切。历史 134 次 HTTP 响应超时在重建原版上也未复现，内部原因仍未定 |

单节点真实 KVM 的 Web 系统盘快照、数据卷挂卸及正常 ACPI 关机已有独立验收记录。本次补齐了同一环境中的 Web raw 上传、中断重传和快照无公钥创建请求。[部署与历次验收](../../deploy/README.md)

## 保留的环境和证据

- 主管理台仍为 `http://127.0.0.1:49455`。新 CirrOS 保持运行，保留源实例、快照和原有资源。新增普通成员 `web-release-member` 及项目 `web-release-a`、`web-release-b`，上传镜像、默认网络和 1 GiB 卷位于项目 A。
- 独立 OVN 管理台为 `http://127.0.0.1:54687`。其控制端、数据库、安全组和未绑定的浮动 IP 与主环境分开保留。数据面测试的隔离容器以退出码 0 结束。
- WSL 发行版 `Ubuntu-26.04` 中，完整证据目录为 `/var/snap/docker/common/openkvm-compose-_eawt2qe/kvm-check/web-release-acceptance`。进入该目录执行 `sha256sum -c SHA256SUMS` 可复核 83 项。专用测试账号口令仅在本机受限目录保存。
- Windows 可查看 `%LOCALAPPDATA%\OpenKVM-Labs\2026-12-04-web-release.zip`。内含 57 个证据文件及校验清单，包括 14 组对照截图、布局、原始创建请求和来宾检查结果。包 SHA-256 为 `c8c0241c3fa4b93df6258ec391c9bf2683f6bd3c1bda113231e2b0aae072d007`。
