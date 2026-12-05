#!/usr/bin/env bash
# Called by TestOVNLogicalFlows with a private southbound DB and three LSPs.
set -euo pipefail
sb=$1
dir=$(mktemp -d "${OVS_RUNDIR:?}/ping.XXXXXX")
prefix="okvm-${dir##*.}-"
namespaces=() pids=()
cleanup() {
  local rc=$?
  trap - EXIT
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null || true; done
  wait || true
  for ns in "${namespaces[@]}"; do ip netns del "$ns" || true; done
  if ((rc)); then tail -n 14 "$dir"/*/*.log >&2 || true; fi
  exit "$rc"
}
trap cleanup EXIT
for name in a b c fabric guest peer tenant internet; do
  ip netns add "$prefix$name"
  namespaces+=("$prefix$name")
  ip -n "$prefix$name" link set lo up
done
ip -n "${prefix}fabric" link add underlay type bridge
ip -n "${prefix}fabric" link set underlay up
on() {
  local host=$1
  shift
  ip netns exec "$prefix$host" env OVS_RUNDIR="$dir/$host" OVN_RUNDIR="$dir/$host" "$@"
}
start() {
  local host=$1 cmd=$2
  shift 2
  ip netns exec "$prefix$host" env OVS_RUNDIR="$dir/$host" OVN_RUNDIR="$dir/$host" "$cmd" "$@" >"$dir/$host/$cmd.log" 2>&1 &
  pids+=("$!")
}
# Run foreground daemons directly so each PID in the cleanup list owns a daemon.
for host in a b c; do
  ip=192.0.2.1
  if [[ $host == b ]]; then ip=192.0.2.2; fi
  if [[ $host == c ]]; then ip=192.0.2.3; fi
  ip -n "$prefix$host" link add underlay type veth peer name "to-$host" netns "${prefix}fabric"
  ip -n "${prefix}fabric" link set "to-$host" master underlay up
  ip -n "$prefix$host" addr add "$ip/24" dev underlay
  ip -n "$prefix$host" link set underlay up
  mkdir "$dir/$host"
  ovsdb-tool create "$dir/$host/ovs.db" "${OVS_PKGDATADIR:-/usr/share/openvswitch}/vswitch.ovsschema"
  start "$host" ovsdb-server "--remote=punix:$dir/$host/db.sock" "--unixctl=$dir/$host/db.ctl" "$dir/$host/ovs.db"
  for ((i=0; i<100; i++)); do [[ -S $dir/$host/db.sock ]] && break; sleep .05; done
  on "$host" ovs-vsctl --timeout=5 --no-wait init
  on "$host" ovs-vsctl --timeout=5 --no-wait set Open_vSwitch . \
    "external_ids:system-id=compute-$host" "external_ids:ovn-remote=$sb" \
    "external_ids:ovn-encap-ip=$ip" external_ids:ovn-encap-type=geneve \
    other_config:n-handler-threads=1 other_config:n-revalidator-threads=1
  start "$host" ovs-vswitchd "--unixctl=$dir/$host/vswitchd.ctl" "unix:$dir/$host/db.sock"
  on "$host" ovs-vsctl --timeout=10 add-br br-int -- set bridge br-int fail_mode=secure
  start "$host" ovn-controller "--unixctl=$dir/$host/ovn.ctl" "unix:$dir/$host/db.sock"
  if [[ $host == a ]]; then primary_controller=$!; fi
done
ip -n "${prefix}internet" link add public type bridge
# Keep the simulated upstream router's MAC stable when one switch port is
# disconnected. Otherwise Linux may adopt a new MAC from the remaining port.
ip -n "${prefix}internet" link set public address 02:00:00:00:fe:01
ip -n "${prefix}internet" link set public up
ip -n "${prefix}internet" addr add 198.51.100.1/24 dev public
for host in a b; do
  on "$host" ovs-vsctl --timeout=10 add-br br-public -- set Open_vSwitch . external_ids:ovn-bridge-mappings=public:br-public
  ip -n "$prefix$host" link add ext-wire type veth peer name "gw-$host" netns "${prefix}internet"
  ip -n "$prefix$host" link set ext-wire up
  on "$host" ovs-vsctl --timeout=10 add-port br-public ext-wire
  probe_ip=198.51.100.2
  if [[ $host == b ]]; then probe_ip=198.51.100.3; fi
  ip -n "$prefix$host" link set br-public up
  ip -n "$prefix$host" addr add "$probe_ip/24" dev br-public
  ip -n "${prefix}internet" link set "gw-$host" master public up
done
ip -n "${prefix}internet" addr add 203.0.113.8/32 dev lo
cat >"$dir/dhcp-hook" <<'HOOK'
#!/bin/sh
if [ "$1" = bound ]; then
  ip addr replace "$ip/24" dev "$interface"
  if [ -n "$router" ]; then ip route replace default via "$router" dev "$interface"; fi
fi
HOOK
chmod +x "$dir/dhcp-hook"
guest() {
  local host=$1 guest=$2 id=$3 mac=$4 expected=$5
  ip -n "$prefix$host" link add "tap-$guest" type veth peer name eth0 netns "$prefix$guest"
  ip -n "$prefix$host" link set "tap-$guest" up
  ip -n "$prefix$guest" link set eth0 address "$mac" mtu 1400 up
  on "$host" ovs-vsctl --timeout=10 add-port br-int "tap-$guest" -- set Interface "tap-$guest" "external_ids:iface-id=$id"
  on "$guest" busybox udhcpc -f -n -q -i eth0 -t 12 -T 1 -s "$dir/dhcp-hook"
  ip -n "$prefix$guest" -4 -o addr show dev eth0 | grep -Fq " $expected/24 "
}
guest a guest "$2" 02:00:0a:60:00:0a 10.96.0.10
guest c peer "$3" 02:00:0a:60:00:0b 10.96.0.11
guest c tenant "$4" 02:00:0a:60:01:0a 10.96.1.10
echo 'ok' >"$dir/probe"
listener() {
  local guest=$1 port=$2
  ip netns exec "$prefix$guest" busybox httpd -f -p "$port" -h "$dir" &
  pids+=("$!")
  on "$guest" curl --noproxy '*' --retry 4 --retry-connrefused --retry-delay 1 --max-time 2 -fsS "http://127.0.0.1:$port/probe" >/dev/null
}
listener guest 8080
listener tenant 8082
listener guest 8081
listener peer 8443
listener peer 8445
listener internet 8445
# Return the address seen by the external server to check outbound SNAT.
ip netns exec "${prefix}internet" python3 -u -c '
from http.server import BaseHTTPRequestHandler, HTTPServer
class Echo(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(self.client_address[0].encode())
HTTPServer(("0.0.0.0",8443),Echo).serve_forever()' &
pids+=("$!")
floating_traffic() {
  local rc=0
  [[ $(on internet curl --noproxy '*' --interface 203.0.113.8 --retry 3 --retry-all-errors --max-time 3 -fsS http://198.51.100.100:8080/probe) == ok ]]
  [[ $(on internet curl --noproxy '*' --interface 203.0.113.8 --retry 3 --retry-all-errors --max-time 3 -fsS http://198.51.100.102:8082/probe) == ok ]]
  [[ $(on guest curl --noproxy '*' --max-time 3 -fsS http://203.0.113.8:8443/) == 198.51.100.100 ]]
  [[ $(on tenant curl --noproxy '*' --max-time 3 -fsS http://203.0.113.8:8443/) == 198.51.100.102 ]]
  on internet curl --noproxy '*' --interface 203.0.113.8 --max-time 2 -fs http://198.51.100.100:8081/probe || rc=$?
  [[ $rc == 28 ]]
  rc=0
  on guest curl --noproxy '*' --max-time 2 -fs http://203.0.113.8:8445/probe || rc=$?
  [[ $rc == 28 ]]
}
# A VM without a binding cannot use the gateway as an un-NATed exit.
# An upstream host cannot bypass DNAT by routing the guest's fixed IP directly.
ip -n "${prefix}internet" route add 10.96.0.0/24 via 198.51.100.97
direct_rc=0
on internet curl --noproxy '*' --interface 203.0.113.8 --max-time 2 -fs http://10.96.0.10:8080/probe || direct_rc=$?
[[ $direct_rc == 28 ]]
direct_rc=0
on peer curl --noproxy '*' --max-time 2 -fs http://203.0.113.8:8443/ || direct_rc=$?
[[ $direct_rc == 28 ]]
tcp_policy() {
  local from=$1 dst=$2 allow=$3 deny=$4 rc=0
  [[ $(on "$from" curl --noproxy '*' -fsS --max-time 3 "http://$dst:$allow/probe") == ok ]]
  on "$from" curl --noproxy '*' -fs --max-time 2 "http://$dst:$deny/probe" >/dev/null || rc=$?
  [[ $rc == 28 ]] || { echo "Expected timeout on TCP/$deny, got $rc" >&2; return 1; }
}
tcp_policy peer 10.96.0.10 8080 8081
tcp_policy guest 10.96.0.11 8443 8445
floating_traffic
on guest ping -c 3 -W 2 10.96.0.11
on peer ping -c 2 -W 2 10.96.0.10
# Give both guests a route and a permanent neighbor entry to ensure the
# cross-project check exercises forwarding even if a tenant knows the peer MAC.
ip -n "${prefix}guest" route add 10.96.1.10/32 dev eth0
ip -n "${prefix}guest" neigh replace 10.96.1.10 lladdr 02:00:0a:60:01:0a nud permanent dev eth0
ip -n "${prefix}tenant" route add 10.96.0.10/32 dev eth0
ip -n "${prefix}tenant" neigh replace 10.96.0.10 lladdr 02:00:0a:60:00:0a nud permanent dev eth0
rc=0
on guest ping -c 2 -W 1 10.96.1.10 || rc=$?
[[ $rc == 1 ]] || { echo "Expected cross-project ping to receive no replies, got $rc" >&2; exit 1; }

# Move the host end of the guest link between the two independent OVS instances.
# The test above this script exercises these NB updates via Driver.MovePort.
ovn-nbctl --timeout=10 --wait=sb "--db=$5" lsp-set-options "$2" requested-chassis=compute-a,compute-b
on a ovs-vsctl --timeout=10 del-port br-int tap-guest
ip -n "${prefix}a" link set tap-guest netns "${prefix}b"
ip -n "${prefix}b" link set tap-guest up
on b ovs-vsctl --timeout=10 add-port br-int tap-guest -- set Interface tap-guest "external_ids:iface-id=$2"
ovn-nbctl --timeout=10 --wait=sb "--db=$5" lsp-set-options "$2" requested-chassis=compute-b
on b ovs-vsctl --timeout=10 wait-until Interface tap-guest external_ids:ovn-installed=true
[[ $(on b ovs-vsctl --bare --columns=name find Interface "external_ids:iface-id=$2" external_ids:ovn-installed=true) == tap-guest ]]
on guest busybox udhcpc -f -n -q -i eth0 -t 8 -T 1 -s "$dir/dhcp-hook"
ip -n "${prefix}guest" -4 -o addr show dev eth0 | grep -Fq ' 10.96.0.10/24 '
ip -n "${prefix}guest" -o link show eth0 | grep -Fq '02:00:0a:60:00:0a'
on guest ping -c 2 -W 2 10.96.0.11
tcp_policy peer 10.96.0.10 8080 8081
tcp_policy guest 10.96.0.11 8443 8445
floating_traffic
wait_gateway() {
  local uuid
  uuid=$(ovn-sbctl --timeout=5 "--db=$sb" get Chassis "compute-$1" _uuid)
  ovn-sbctl --timeout=45 "--db=$sb" wait-until Port_Binding "cr-$2" "chassis=$uuid"
}
wait_gateway a "$6"
# Take the primary offline without changing NB configuration or removing its
# stale SB chassis registration. B retains a BFD path to tenant compute C.
ip -n "${prefix}a" link set ext-wire down
ip -n "${prefix}a" link set underlay down
kill -KILL "$primary_controller"
wait "$primary_controller" 2>/dev/null || true
wait_gateway b "$6"
floating_traffic
echo "standby served original floating addresses and security rules"
ip -n "${prefix}a" link set underlay up
ip -n "${prefix}a" link set ext-wire up
start a ovn-controller "--unixctl=$dir/a/ovn.ctl" "unix:$dir/a/db.sock"
wait_gateway a "$6"
floating_traffic
echo "monitor-uplinks $dir"
read -r result
[[ $result == ok ]]
# Tunnel and controllers stay up during both failures.
ip -n "${prefix}a" link set ext-wire down
wait_gateway b "$6"
floating_traffic
echo "backup forwarded with primary provider interface down"
ip -n "${prefix}a" link set ext-wire up
wait_gateway a "$6"
floating_traffic
# Remove only the primary's upstream forwarding path, preserving carrier.
ip -n "${prefix}internet" link set gw-a nomaster
[[ $(on a cat /sys/class/net/ext-wire/carrier) == 1 ]]
on a ping -c 1 -W 1 192.0.2.2
on b ping -4 -I br-public -c 1 -W 2 198.51.100.1
wait_gateway b "$6"
floating_traffic
echo "backup forwarded with primary carrier up and upstream unreachable"
ip -n "${prefix}internet" link set gw-a master public
wait_gateway a "$6"
floating_traffic
echo unbind-floating-ip
read -r result
[[ $result == ok ]]
[[ $(on internet curl --noproxy '*' --interface 203.0.113.8 --max-time 3 -fsS http://198.51.100.102:8082/probe) == ok ]]
on a ovn-appctl -t "$dir/a/ovn.ctl" connection-status
rc=0
on internet curl --noproxy '*' --interface 203.0.113.8 --max-time 2 -fs http://198.51.100.100:8080/probe || rc=$?
[[ $rc == 28 || $rc == 7 ]]
rc=0
on guest curl --noproxy '*' --max-time 2 -fs http://203.0.113.8:8443/ || rc=$?
[[ $rc == 28 || $rc == 7 ]]
tcp_policy peer 10.96.0.10 8080 8081
