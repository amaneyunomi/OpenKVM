// SPDX-License-Identifier: (GPL-2.0-only OR MIT)
#include <linux/bpf.h>
#include <linux/vhost.h>
#include <bpf/bpf_helpers.h>

struct watch {
    __u64 ns_dev, ns_ino;
    __u32 pid, vhost_fd;
};

struct {
    __uint(type, BPF_MAP_TYPE_ARRAY);
    __uint(max_entries, 1);
    __type(key, __u32);
    __type(value, struct watch);
} config SEC(".maps");

struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 4096);
} events SEC(".maps");

// sys_enter_ioctl tracepoint layout on Linux x86-64.
struct ioctl_entry {
    __u64 header, syscall, fd, cmd, arg;
};

static __u64 rx_thread;

SEC("tracepoint/syscalls/sys_enter_ioctl")
int observe_detach(struct ioctl_entry *ctx)
{
    if (ctx->cmd != VHOST_NET_SET_BACKEND)
        return 0;
    __u32 key = 0;
    struct watch *w = bpf_map_lookup_elem(&config, &key);
    if (!w || ctx->fd != w->vhost_fd)
        return 0;
    struct bpf_pidns_info ids;
    if (bpf_get_ns_current_pid_tgid(w->ns_dev, w->ns_ino, &ids, sizeof(ids)) ||
        ids.tgid != w->pid)
        return 0;
    char comm[16];
    if (bpf_get_current_comm(comm, sizeof(comm)) ||
        __builtin_memcmp(comm, "mig/src/main", sizeof("mig/src/main")))
        return 0;
    struct vhost_vring_file queue;
    if (bpf_probe_read_user(&queue, sizeof(queue), (void *)ctx->arg))
        return 0;
    // QEMU 10.2.1's outgoing precopy thread stops the vCPUs and detaches
    // queue 0 (RX), checks success, then detaches queue 1 (TX).
    __u64 thread = bpf_get_current_pid_tgid();
    if (queue.index == 1 && queue.fd == -1 && rx_thread == thread)
        bpf_ringbuf_output(&events, &thread, sizeof(thread), 0);
    rx_thread = queue.index == 0 && queue.fd == -1 ? thread : 0;
    return 0;
}

char LICENSE[] SEC("license") = "Dual MIT/GPL";
