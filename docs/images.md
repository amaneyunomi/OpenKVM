# 镜像管理与图形安装

在管理台选中项目，进入「镜像」→「登记并上传镜像」。选择文件，核对格式并点击「开始上传」。页面根据扩展名预选格式。上传完成后可查看 SHA-256，下载的字节与上传文件一致。

| 上传格式 | 用途与要求 |
| --- | --- |
| ISO | 使用包含 ISO 9660 卷描述符、支持 x86_64 BIOS 启动的安装光盘。虚拟机另有一块空系统盘供安装程序写入 |
| QCOW2 | 支持独立的 v2/v3 磁盘，可直接启动预装系统。带 backing file、外部数据文件或加密的镜像需要先在来源端转换 |
| VHDX | 使用独立磁盘文件。差分盘需要先在来源端合并 |
| VMDK | 使用单文件稀疏盘或单文件 streamOptimized 镜像。分片、独立文本描述文件和依赖父盘的快照链需要先合并 |
| RAW | 上传完整磁盘，例如 `.raw` 或 `.img`。兼容未填写格式的旧镜像记录 |

例如，在能访问**完整磁盘链**的来源机器上，把可信的分片 VMDK 转为独立 QCOW2 后上传：

```bash
qemu-img convert -f vmdk -O qcow2 source.vmdk standalone.qcow2
qemu-img info -f qcow2 standalone.qcow2
```

## 从 ISO 安装系统

1. 在「虚拟机」中创建实例，选择已就绪的安装 ISO 和项目网络。按来宾系统的需求设置内存与系统盘容量。当前机型使用 x86_64 BIOS、virtio 磁盘和网卡，安装介质应自带相应驱动。
2. 等待实例就绪且电源为运行中，在详情页点击「打开 noVNC 控制台」。点击画面后即可向安装程序发送键盘和鼠标输入。空系统盘会回落到安装光盘启动。
3. 将系统安装到 virtio 系统盘（Linux 通常为 `/dev/vda`）。安装完成后正常关机。如果安装环境未处理面板的关机请求，可在来宾控制台执行关机。
4. 确认电源为 `shut off`，点击「弹出安装 ISO」，等到实例恢复 `ready` 再启动。再次打开控制台验证硬盘中的系统。NoCloud 种子盘保留，项目中的 ISO 可供其他虚拟机使用。

使用已经装好系统的磁盘镜像时，直接在创建实例时选择该镜像即可。系统盘容量至少等于镜像的虚拟容量，支持 NoCloud 的来宾还可读取创建时指定的 SSH 公钥。

## 封装、下载与克隆

在来宾内完成所需配置，清除不希望分发的凭据与业务数据，再正常关机。在详情页选择「创建系统盘快照」，填写新镜像名称和封装格式。QCOW2 适用于再次导入 KVM，也可按目标平台选择 VHDX、VMDK 或 RAW。任务返回后，在项目镜像列表等待新镜像就绪。

封装输出为独立的完整系统盘，仅包含系统盘数据。另挂的数据卷、安装光盘和实例的 CPU、内存、网络配置均不在文件中。下载后可用 `sha256sum` 与管理台校对，也可直接选中项目中的快照创建新实例。项目内从快照克隆 Linux 来宾时会执行既有的 SSH 授权清理；下载后作为普通镜像重新上传会保留文件内原有内容。[快照与克隆 API](api.md#镜像虚拟机快照和迁移)

## 已有部署启用控制台

新建实例自动配置 VNC Unix 套接字。对升级前已存在的虚拟机，先正常关机，再点击「启用图形控制台」，启动后即可连接。已有自定义图形设备的实例需由管理员核对 libvirt 配置。远程计算节点通过 OpenSSH 原生 Unix 域套接字转发（`ssh -W`）连接该实例的套接字，远端 `sshd` 需保持允许本地流转发（`AllowStreamLocalForwarding yes`，OpenSSH 默认开启），且 SSH 账号有权限访问 `/run/libvirt/qemu/openkvm-<UUID>.vnc`。

浏览器从管理台同源建立 WebSocket。远程访问使用 HTTPS，本机可用 `http://localhost` 或 `http://127.0.0.1`。宿主机无需对外发布 5900 系列端口。Compose 需要重新构建 Web 和 API。原生安装脚本会升级原样保留的旧版默认 Nginx 站点；使用自定义代理的部署，在 Nginx 的 `http` 上下文添加一次：

```nginx
map $http_upgrade $openkvm_connection {
    default upgrade;
    ''      close;
}
```

在管理台代理到 OpenKVM API 的现有 `location /v1/` 块中设置以下指令。保留站点原有的监听地址、证书和 `proxy_pass`。如已有 Host 或 Connection 指令，应更新对应指令。

```nginx
proxy_http_version 1.1;
proxy_set_header Host $http_host;
proxy_set_header Upgrade $http_upgrade;
proxy_set_header Connection $openkvm_connection;
proxy_read_timeout 1h;
```

执行 `sudo nginx -t && sudo systemctl reload nginx`。浏览器开发者工具中，控制台连接应返回 `101 Switching Protocols`。会话过期后重新登录，迁移完成后在实例详情中重新打开控制台。[部署与证书配置](operations.md)
