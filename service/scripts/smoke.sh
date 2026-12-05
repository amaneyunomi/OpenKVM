#!/usr/bin/env bash
# Exercise a running OpenKVM host using a temporary project and a bootable raw disk.
set -euo pipefail
: "${OPENKVM_TOKEN:?set an administrator token}"
raw=${1:?usage: bash scripts/smoke.sh /path/to/bootable.raw [public-key-file]}
test -s "$raw"
key=""
if [[ $# -gt 1 ]]; then key=$(cat "$2"); fi
base=${OPENKVM_URL:-http://127.0.0.1:8080}/v1
auth=(-H "Authorization: Bearer $OPENKVM_TOKEN")
api() { curl --fail-with-body --silent --show-error "${auth[@]}" -H 'Content-Type: application/json' "$@"; }
project=$(api -X POST "$base/projects" -d "$(jq -nc --arg name "smoke-$(date +%s)-$$" '{name:$name}')" | jq -er .id)
p=$base/projects/$project
net="" img="" vol="" vm=""
wait_ready() {
  local record phase
  for ((i=0; i<300; i++)); do
    record=$(api "$1") || return 1
    phase=$(jq -r .status <<<"$record")
    case "$phase" in ready) return 0;; error) echo "$record" >&2; return 1;; esac
    sleep 1
  done
  echo "Timed out waiting for $1" >&2
  return 1
}
delete_resource() {
  local url=$1 status
  api -X DELETE "$url" >/dev/null || return 1
  for ((i=0; i<120; i++)); do
    status=$(curl -sS "${auth[@]}" -o /dev/null -w '%{http_code}' "$url") || return 1
    case "$status" in 404) return 0;; 200) sleep 1;; *) return 1;; esac
  done
  return 1
}
cleanup() {
  local rc=$?
  trap - EXIT
  for path in "servers/$vm" "volumes/$vol" "images/$img" "networks/$net"; do
    if [[ $path != */ ]]; then delete_resource "$p/$path" || rc=1; fi
  done
  api -X DELETE "$p" >/dev/null || { echo "Inspect temporary project $project" >&2; rc=1; }
  exit "$rc"
}
trap cleanup EXIT
size=$(stat -c %s "$raw")
disk=$(( (size+1073741823)/1073741824 ))
img=$(api -X POST "$p/images" -d "$(jq -nc --argjson n "$size" '{name:"boot",spec:{size_bytes:$n}}')" | jq -er .id)
curl --fail-with-body --silent --show-error "${auth[@]}" -T "$raw" "$p/images/$img/data" | jq -e '.status=="ready"' >/dev/null
net=$(api -X POST "$p/networks" -d '{"name":"private"}' | jq -er .id)
vol=$(api -X POST "$p/volumes" -d '{"name":"data","spec":{"disk_gib":1}}' | jq -er .id)
wait_ready "$p/networks/$net"
wait_ready "$p/volumes/$vol"
body=$(jq -nc --arg img "$img" --arg net "$net" --arg vol "$vol" --arg key "$key" --argjson disk "$disk" \
  '{name:"smoke",spec:{vcpus:1,memory_mib:1024,disk_gib:$disk,image_id:$img,network_id:$net,volume_ids:[$vol],ssh_public_key:$key}}')
vm=$(api -X POST "$p/servers" -d "$body" | jq -er .id)
wait_ready "$p/servers/$vm"
server=$(api "$p/servers/$vm")
node=$(jq -er .node_id <<<"$server")
identity=$(jq -c 'if .port then [.id,.port.ipv4,.port.mac] else null end' <<<"$server")
api "$base/nodes/$node" | jq -e '.online and .reserved.vcpus >= 1' >/dev/null
api "$p/servers/$vm/runtime" | jq -e '.power_state=="running"' >/dev/null
migrate_to() {
  local mode=$1 target=$2 job record state
  job=$(api -X POST "$p/servers/$vm/migrations" \
    -d "$(jq -nc --arg mode "$mode" --arg target "$target" '{mode:$mode,target_node_id:$target}')" | jq -er .migration.id)
  for ((attempt=0; attempt<1800; attempt++)); do
    record=$(api "$p/servers/$vm")
    state=$(jq -er --arg job "$job" 'select(.migration.id==$job) | .migration.stage' <<<"$record")
    case "$state" in
      succeeded)
        jq -e --arg target "$target" --argjson identity "$identity" '
          .node_id==$target and .status=="ready" and
          (if $identity==null then .port==null else [.id,.port.ipv4,.port.mac]==$identity end)
        ' <<<"$record" >/dev/null
        return;;
      rolled_back) echo "$record" >&2; return 1;;
    esac
    sleep 2
  done
  echo "Migration $job is still pending in project $project" >&2
  return 1
}
if [[ ${OPENKVM_SMOKE_MIGRATION:-0} == 1 ]]; then
  target=$(api "$base/nodes" | jq -er --arg source "$node" --arg chassis "$(jq -r '.port.chassis // ""' <<<"$server")" \
    'first(.[] | select(.id!=$source and .enabled and .online and .available.vcpus>=1 and .available.memory_mib>=1024)
      | select($chassis=="" or (.ovn_chassis and .ovn_chassis!=$chassis)) | .id)')
  migrate_to live "$target"
  api "$p/servers/$vm/runtime" | jq -e '.power_state=="running"' >/dev/null
fi
api -X POST "$p/servers/$vm/actions/stop" >/dev/null
api "$p/servers/$vm/runtime" | jq -e '.power_state=="shut off"' >/dev/null
if [[ ${OPENKVM_SMOKE_MIGRATION:-0} == 1 ]]; then
  migrate_to cold "$node"
  api "$p/servers/$vm/runtime" | jq -e '.power_state=="shut off"' >/dev/null
fi
api -X DELETE "$p/servers/$vm/volumes/$vol" >/dev/null
wait_ready "$p/servers/$vm"
api -X POST "$p/servers/$vm/actions/start" >/dev/null
api "$p/servers/$vm/runtime" | jq -e '.power_state=="running"' >/dev/null
echo "Verified KVM placement on $node, power cycle and offline volume detach for $vm"
