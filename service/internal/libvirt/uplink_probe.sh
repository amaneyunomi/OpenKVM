#!/bin/sh
# Read-only probe executed locally on each candidate through sh -s.
set -eu
chassis=$1 nic=$2 physnet=$3 upstream=$4
result() { printf 'OPENKVM_UPLINK=%s\n' "$1"; exit 0; }

settings=$(ovs-vsctl --timeout=2 get Open_vSwitch . external_ids:system-id external_ids:ovn-bridge-mappings)
actual=$(printf '%s\n' "$settings" | sed -n '1{s/"//g;p;}')
[ "$actual" = "$chassis" ] || result chassis_mismatch
bridge=$(printf '%s\n' "$settings" | sed -n '2{s/"//g;p;}' | tr ',' '\n' | awk -F: -v net="$physnet" '$1 == net { print $2 }')
[ -n "$bridge" ] || result bridge_mismatch
[ "$nic" != "$bridge" ] || result bridge_mismatch
member=$(ovs-vsctl --timeout=2 iface-to-br "$nic")
[ "$member" = "$bridge" ] || result bridge_mismatch
# Linux can return EINVAL reading carrier on an administratively down port.
flags=$(cat "/sys/class/net/$nic/flags")
[ "$((flags & 1))" -ne 0 ] || result interface_down
carrier=$(cat "/sys/class/net/$nic/carrier")
[ "$carrier" = 1 ] || result interface_down
addresses=$(ip -4 -o addr show dev "$bridge" scope global)
[ -n "$addresses" ] || result no_probe_address
rc=0
ping -4 -n -q -I "$bridge" -c 1 -W 1 -w 2 "$upstream" >/dev/null 2>&1 || rc=$?
case $rc in
  0) result reachable ;;
  1) result upstream_unreachable ;;
  *) result ping_error ;;
esac
