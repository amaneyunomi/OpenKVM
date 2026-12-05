// SPDX-License-Identifier: MIT
#include <bpf/bpf.h>
#include <bpf/libbpf.h>
#include <arpa/inet.h>
#include <linux/filter.h>
#include <linux/if_ether.h>
#include <linux/if_packet.h>
#include <net/if.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

struct watch {
    uint64_t ns_dev, ns_ino;
    uint32_t pid, vhost_fd;
};

static int received(void *ctx, void *data, size_t size)
{
    (void)data;
    if (size == sizeof(uint64_t))
        *(int *)ctx = 1;
    return 0;
}

// Only arm host tracing for a VM receiving IPv4 UDP. The socket is bound to
// its validated TAP and the kernel copies at most one byte per match.
static int has_udp(const char *tap, int pidfd)
{
    unsigned int index = if_nametoindex(tap);
    if (!index)
        return 0;
    struct sock_filter code[] = {
        BPF_STMT(BPF_LD | BPF_B | BPF_ABS, SKF_AD_OFF + SKF_AD_PKTTYPE),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PACKET_OUTGOING, 0, 5),
        BPF_STMT(BPF_LD | BPF_H | BPF_ABS, 12),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ETH_P_IP, 0, 3),
        BPF_STMT(BPF_LD | BPF_B | BPF_ABS, ETH_HLEN + 9),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, IPPROTO_UDP, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, 1),
        BPF_STMT(BPF_RET | BPF_K, 0)
    };
    struct sock_fprog filter = { sizeof(code) / sizeof(code[0]), code };
    struct sockaddr_ll addr = { .sll_family = AF_PACKET, .sll_protocol = htons(ETH_P_ALL),
                                .sll_ifindex = (int)index };
    int sock = socket(AF_PACKET, SOCK_RAW | SOCK_CLOEXEC, 0);
    if (sock < 0)
        return 0;
    int matched = 0;
    if (!setsockopt(sock, SOL_SOCKET, SO_ATTACH_FILTER, &filter, sizeof(filter)) &&
        !bind(sock, (struct sockaddr *)&addr, sizeof(addr))) {
        struct pollfd fds[] = { { STDIN_FILENO, POLLIN, 0 }, { pidfd, POLLIN, 0 },
                                { sock, POLLIN, 0 } };
        matched = poll(fds, 3, -1) > 0 && !fds[0].revents && !fds[1].revents &&
                  (fds[2].revents & POLLIN);
    }
    close(sock);
    return matched;
}

// The launcher passes a verified QEMU PID, vhost-net fd and open pidfd.
// The BPF object, map and link are private to this process and never pinned.
int main(int argc, char **argv)
{
    struct stat ns;
    if (argc != 7 || stat("/proc/self/ns/pid", &ns))
        return 1;
    if (!has_udp(argv[6], atoi(argv[3])))
        return 0;
    struct watch config = { ns.st_dev, ns.st_ino, atoi(argv[1]), atoi(argv[2]) };
    struct bpf_object *obj = bpf_object__open_file(
        "/usr/local/lib/openkvm/udp-recovery/rx-stop.bpf.o", NULL);
    if (!obj || bpf_object__load(obj))
        return 1;
    uint32_t key = 0;
    int fd = bpf_object__find_map_fd_by_name(obj, "config");
    if (bpf_map_update_elem(fd, &key, &config, BPF_ANY))
        return 1;
    int detached = 0;
    struct ring_buffer *ring = ring_buffer__new(
        bpf_object__find_map_fd_by_name(obj, "events"), received, &detached, NULL);
    struct bpf_program *prog = bpf_object__find_program_by_name(obj, "observe_detach");
    if (!ring || !prog)
        return 1;
    struct bpf_link *link = bpf_program__attach_tracepoint(prog, "syscalls", "sys_enter_ioctl");
    if (!link)
        return 1;
    struct pollfd fds[] = {
        { STDIN_FILENO, POLLIN, 0 }, { atoi(argv[3]), POLLIN, 0 },
        { ring_buffer__epoll_fd(ring), POLLIN, 0 }
    };
    while (poll(fds, 3, -1) > 0 && !fds[0].revents && !fds[1].revents) {
        if (ring_buffer__consume(ring) < 0)
            break;
        if (detached) {
            printf("detached %s %s\n", argv[4], argv[5]);
            fflush(stdout);
            poll(fds, 2, -1);
            break;
        }
    }
    bpf_link__destroy(link);
    ring_buffer__free(ring);
    bpf_object__close(obj);
    return 0;
}
