// SPDX-License-Identifier: MIT
// Loaded separately for each incoming TAP. Only the initial return burst
// takes the IFB path. fq uses monotonic earliest-departure timestamps.
#include <linux/bpf.h>
#include <linux/if_ether.h>
#include <linux/ip.h>

#define SEC(name) __attribute__((section(name), used))
#define NS_PER_US 1000ULL

struct recovery {
    struct bpf_spin_lock lock;
    __u64 start, last;
};

struct {
    int (*type)[BPF_MAP_TYPE_ARRAY];
    int (*max_entries)[1];
    __u32 *key;
    struct recovery *value;
} recovery SEC(".maps");

static void *(*lookup)(void *, const void *) = (void *)BPF_FUNC_map_lookup_elem;
static __u64 (*clock_ns)(void) = (void *)BPF_FUNC_ktime_get_ns;
static void (*lock)(struct bpf_spin_lock *) = (void *)BPF_FUNC_spin_lock;
static void (*unlock)(struct bpf_spin_lock *) = (void *)BPF_FUNC_spin_unlock;
static long (*set_time)(struct __sk_buff *, __u64, __u32) = (void *)BPF_FUNC_skb_set_tstamp;

SEC("classifier")
int pace(struct __sk_buff *skb)
{
    struct ethhdr *eth = (void *)(long)skb->data;
    struct iphdr *ip = (void *)(eth + 1);
    void *end = (void *)(long)skb->data_end;
    if ((void *)(ip + 1) > end || eth->h_proto != __builtin_bswap16(ETH_P_IP) ||
        ip->version != 4 || ip->protocol != 17)
        return 0;

    __u32 key = 0;
    struct recovery *r = lookup(&recovery, &key);
    if (!r)
        return 0;
    __u64 now = clock_ns(), due;
    lock(&r->lock);
    if (!r->start) {
        // Send the first datagram immediately so OVS can populate its flow.
        r->start = r->last = due = now;
    } else if (now < r->start + 8000 * NS_PER_US) {
        // A returning burst can follow the first datapath miss in microseconds.
        // Leave time for its upcall, then drain the remaining burst in order.
        __u64 spacing = r->last == r->start ? 4000 : 800;
        due = r->last + spacing * NS_PER_US;
        if (due < now)
            due = now;
        if (due > now + 8000 * NS_PER_US)
            due = now + 8000 * NS_PER_US;
        if (due < r->last)
            due = r->last;
        r->last = due;
    } else {
        due = r->last;
    }
    unlock(&r->lock);
    if (due < now || set_time(skb, due, BPF_SKB_TSTAMP_DELIVERY_MONO))
        return 0;
    return -1; // match: tc mirred redirects to the private IFB and its fq qdisc
}

char program_license[] SEC("license") = "Dual MIT/GPL";
