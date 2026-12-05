# 本地 KVM 镜像与 noVNC 验收

2026-12-05，在 Ubuntu 24.04.5（WSL2）的真实 `/dev/kvm`、libvirt、QEMU 8.2.2 和 Nginx 1.24 上验收。使用独立的项目与 API 数据目录，通过 Edge 访问本地回环地址上的管理台。来宾使用 Alpine Linux 3.22.2 x86_64 标准安装 ISO，配置为 1 vCPU、1024 MiB 内存、2 GiB 系统盘。

| 操作 | 观测结果 |
| --- | --- |
| 上传 ISO、启动安装程序 | 实例从只读安装光盘启动，系统盘和 NoCloud 种子盘独立。通过管理台的 noVNC 画面和键盘，在来宾内完成 `setup-disk -m sys /dev/vda` 安装 |
| 弹出 ISO、从系统盘启动 | 关机后通过 API 弹出 ISO，libvirt 仅保留系统盘及种子盘。重新启动、登录来宾，根分区为 `/dev/vda3`，读回安装时写入的标记 `media-console-install` |
| 四种格式封装 | 通过 API 从关机实例生成并下载下表中的镜像。每个文件的 SHA-256 和字节数与 API 一致，`qemu-img info` 确认虚拟容量均为 2 GiB，均无 backing file。四次 `qemu-img compare` 与源盘比较均一致 |
| 重新上传与启动 | 分别重新上传 QCOW2、VHDX、VMDK，各建一台虚拟机。三台均通过 noVNC 键盘登录，确认根分区为 `/dev/vda3` 并读回同一标记 |
| 前端格式字段 | 在管理台选择 QCOW2 文件，格式自动预选，上传后 API 返回文件长度 196616 字节、虚拟容量 32 MiB。管理台提交系统盘快照携带 `image_format: qcow2`，API 返回 `202`，随后镜像达到 `ready` |
| 旧域启用控制台 | 对本次测试中移除图形设备的关机域连续调用两次启用接口，生成同一 VNC Unix 套接字配置。对照 libvirt XML，磁盘、网卡和控制器均保留 |

| 导出格式 | 下载文件长度（字节） |
| --- | ---: |
| QCOW2 | 216072192 |
| VHDX | 494927872 |
| VMDK | 215875584 |
| RAW | 2147483648 |

后端使用 bbolt 和 PostgreSQL 18.7 分别运行全量 Go 测试，并通过 `go vet ./...`。前端 18 项测试和生产构建通过。

本次验收覆盖单宿主机 Linux BIOS 来宾。跨物理机的 SSH 控制台转发、控制台在迁移后的重连和 Windows 来宾安装仍需在相应环境复核。
