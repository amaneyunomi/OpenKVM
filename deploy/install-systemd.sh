#!/usr/bin/env bash
# Install the native, single-host OpenKVM stack from this checkout.
set -Eeuo pipefail

log()  { echo "OpenKVM: $*"; }
warn() { echo "OpenKVM: WARNING: $*" >&2; }
die()  { echo "OpenKVM: ERROR: $*" >&2; exit 1; }

usage() {
    cat <<'EOF'
Usage:
  sudo bash deploy/install-systemd.sh [--virt-only]
  bash deploy/install-systemd.sh --check
  bash deploy/install-systemd.sh --help

Modes:
  (default)    Check virtualization conditions, install and verify the KVM/libvirt
               runtime, PostgreSQL 18, Nginx, and build/start the OpenKVM stack.
  --virt-only  Check virtualization conditions and install/configure/verify only the
               KVM/libvirt/QEMU runtime environment (for Compose hosts or compute nodes).
  --check      Inspect virtualization conditions and current libvirt readiness without
               modifying the host or installing packages.
  --help, -h   Show this help message.

Environment variables (first native install only):
  OPENKVM_API_PORT  Loopback port for openkvm API (default: 8080)
  OPENKVM_WEB_PORT  Loopback port for Nginx web UI (default: 8088)
EOF
}

mode=install
while (($# > 0)); do
    case "$1" in
        --check)
            mode=check
            ;;
        --virt-only)
            mode=virt-only
            ;;
        --help|-h)
            usage
            exit 0
            ;;
        *)
            usage >&2
            exit 2
            ;;
    esac
    shift
done

base=/opt/openkvm-native
conf=/etc/openkvm-native
data=/var/lib/openkvm-native
site=/etc/nginx/conf.d/openkvm-native.conf
unit=/etc/systemd/system/openkvm-api.service

cpu_vendor=""
has_vmx=false
has_svm=false
kvm_mod=""
is_guest_vm=false
is_wsl=false
is_container=false
qemu_user=""

check_platform() {
    [[ $(uname -s) == Linux && $(uname -m) == x86_64 ]] || die "Requires Linux amd64 (x86_64)."
    [[ -r /etc/os-release ]] || die "Cannot read /etc/os-release."
    # shellcheck source=/dev/null
    . /etc/os-release
    case "${ID:-}:${VERSION_ID:-}" in
        ubuntu:24.04|ubuntu:26.04|debian:12|debian:13) ;;
        *) die "Supported on Ubuntu 24.04/26.04 and Debian 12/13 (found ${ID:-unknown}:${VERSION_ID:-unknown})." ;;
    esac
    if [[ $mode != check ]]; then
        [[ $EUID == 0 ]] || die "Run with sudo."
        [[ -d /run/systemd/system ]] || die "Requires systemd as the active init system."
        command -v apt-get >/dev/null 2>&1 || die "Requires APT (apt-get)."
    fi
}

detect_virtualization_context() {
    [[ -r /proc/cpuinfo ]] || die "Cannot read /proc/cpuinfo."
    cpu_vendor=$(awk -F': *' '/^vendor_id/{print $2; exit}' /proc/cpuinfo || true)
    local flags
    flags=$(awk -F': *' '/^flags/{print $2; exit}' /proc/cpuinfo || true)

    if grep -qw 'vmx' <<<"$flags"; then
        has_vmx=true
        kvm_mod=kvm_intel
    fi
    if grep -qw 'svm' <<<"$flags"; then
        has_svm=true
        kvm_mod=kvm_amd
    fi
    if [[ -z $kvm_mod ]]; then
        case "$cpu_vendor" in
            GenuineIntel) kvm_mod=kvm_intel ;;
            AuthenticAMD) kvm_mod=kvm_amd ;;
        esac
    fi

    if grep -qw 'hypervisor' <<<"$flags"; then
        is_guest_vm=true
    fi
    if grep -qiE 'microsoft|wsl' /proc/sys/kernel/osrelease /proc/version 2>/dev/null; then
        is_wsl=true
        is_guest_vm=true
    fi
    if command -v systemd-detect-virt >/dev/null 2>&1; then
        local container_virt
        container_virt=$(systemd-detect-virt --container 2>/dev/null || true)
        if [[ $container_virt == wsl ]]; then
            is_wsl=true
            is_guest_vm=true
        elif [[ -n $container_virt && $container_virt != none ]]; then
            is_container=true
        fi
        if systemd-detect-virt --vm --quiet 2>/dev/null; then
            is_guest_vm=true
        fi
    fi
}

explain_missing_kvm_hardware() {
    if $is_container; then
        echo "Running inside a container; bare-metal or VM systemd host with hardware KVM is required."
    elif $is_wsl; then
        echo "Hardware virtualization flags (vmx/svm) are not exposed in WSL2. Enable nestedVirtualization=true in %USERPROFILE%\\.wslconfig, enable Intel VT-x/AMD-V in BIOS/UEFI, then run 'wsl --shutdown'."
    elif $is_guest_vm; then
        echo "Hardware virtualization flags (vmx/svm) are not exposed to this VM. Enable nested virtualization (e.g. host-passthrough CPU mode) on the parent hypervisor."
    else
        echo "CPU hardware virtualization (Intel VT-x / AMD-V) is unsupported or disabled. Enable VT-x / SVM in BIOS/UEFI firmware."
    fi
}

explain_kvm_module_failure() {
    local dmesg_hint=""
    if command -v dmesg >/dev/null 2>&1; then
        dmesg_hint=$(dmesg 2>/dev/null | grep -iE 'kvm|vmx|svm' | tail -n 5 || true)
    fi
    if [[ $dmesg_hint == *"disabled by bios"* || $dmesg_hint == *"disabled by BIOS"* ]]; then
        echo "Hardware virtualization is disabled by BIOS/UEFI firmware even though the CPU supports $kvm_mod. Enable VT-x / AMD-V in firmware settings."
        return
    fi
    if $is_wsl; then
        echo "Could not initialize /dev/kvm in WSL2. Ensure nestedVirtualization=true in %USERPROFILE%\\.wslconfig and Intel VT-x/AMD-V is enabled in BIOS/UEFI."
        return
    fi
    if $is_guest_vm; then
        echo "Could not load KVM ($kvm_mod) inside this VM. Verify nested virtualization is enabled on the parent hypervisor (kvm_intel/kvm_amd nested=1)."
        return
    fi
    echo "Could not initialize /dev/kvm (${kvm_mod:-kvm}). Check BIOS/UEFI virtualization settings and verify no conflicting hypervisor is holding VT-x/AMD-V."
}

persist_kvm_modules() {
    local conf_file=/etc/modules-load.d/openkvm-kvm.conf
    local mod candidates=(kvm)
    [[ -n $kvm_mod ]] && candidates+=("$kvm_mod")
    candidates+=(tun vhost_net)

    local persist=()
    for mod in "${candidates[@]}"; do
        if modinfo "$mod" >/dev/null 2>&1; then
            persist+=("$mod")
        fi
    done
    if ((${#persist[@]} > 0)); then
        printf '%s\n' "${persist[@]}" > "$work/openkvm-kvm.conf"
        install -d -m 0755 /etc/modules-load.d
        install -m 0644 "$work/openkvm-kvm.conf" "$conf_file"
    fi
}

prepare_kvm_runtime() {
    detect_virtualization_context
    if $is_container; then
        die "$(explain_missing_kvm_hardware)"
    fi
    if ! $has_vmx && ! $has_svm; then
        die "$(explain_missing_kvm_hardware)"
    fi

    if [[ ! -c /dev/kvm ]]; then
        log "Attempting to load KVM kernel modules (${kvm_mod:-kvm})..."
        modprobe kvm 2>/dev/null || true
        if [[ -n $kvm_mod ]]; then
            modprobe "$kvm_mod" 2>/dev/null || true
        fi
        if command -v udevadm >/dev/null 2>&1; then
            udevadm settle --timeout=5 2>/dev/null || true
        fi
        if [[ ! -c /dev/kvm ]]; then
            die "$(explain_kvm_module_failure)"
        fi
    fi

    if ! ( exec 8<>/dev/kvm ) 2>/dev/null; then
        die "Device /dev/kvm exists but cannot be opened. $(explain_kvm_module_failure)"
    fi

    if [[ ! -c /dev/net/tun ]]; then
        log "Loading tun kernel module..."
        modprobe tun 2>/dev/null || true
        if command -v udevadm >/dev/null 2>&1; then
            udevadm settle --timeout=5 2>/dev/null || true
        fi
        [[ -c /dev/net/tun ]] || die "Required device /dev/net/tun is unavailable."
    fi

    if [[ ! -c /dev/vhost-net ]]; then
        modprobe vhost_net 2>/dev/null || true
    fi
    if [[ ! -c /dev/vhost-net ]]; then
        warn "/dev/vhost-net is unavailable; QEMU will run without vhost-net acceleration."
    fi

    persist_kvm_modules
    log "Virtualization preflight passed (CPU: ${cpu_vendor:-unknown}, module: ${kvm_mod:-kvm}, /dev/kvm usable)."
}

detect_qemu_user() {
    if id -u libvirt-qemu >/dev/null 2>&1; then
        qemu_user=libvirt-qemu
    elif id -u qemu >/dev/null 2>&1; then
        qemu_user=qemu
    else
        qemu_user=""
    fi
}

ensure_kvm_permissions() {
    if command -v udevadm >/dev/null 2>&1; then
        udevadm trigger --action=change /dev/kvm 2>/dev/null || true
        udevadm settle --timeout=5 2>/dev/null || true
    fi
    detect_qemu_user
    [[ -n $qemu_user ]] || return 0

    if ! runuser -u "$qemu_user" -- test -r /dev/kvm -a -w /dev/kvm; then
        if getent group kvm >/dev/null 2>&1; then
            usermod -aG kvm "$qemu_user" 2>/dev/null || true
            chgrp kvm /dev/kvm 2>/dev/null || true
            chmod 0660 /dev/kvm 2>/dev/null || true
        fi
    fi
    runuser -u "$qemu_user" -- test -r /dev/kvm -a -w /dev/kvm ||
        die "QEMU user ($qemu_user) lacks read/write access to /dev/kvm."
}

extract_host_uuid() {
    awk '/<host>/{in_host=1} in_host && /<uuid>/{gsub(/.*<uuid>|<\/uuid>.*/, ""); gsub(/^[[:space:]]+|[[:space:]]+$/, ""); print; exit}'
}

ensure_persistent_host_uuid() {
    local caps host_uuid conf_file=/etc/libvirt/libvirtd.conf
    if { systemctl is-active --quiet virtqemud.socket || systemctl is-active --quiet virtqemud.service; } && [[ -f /etc/libvirt/virtqemud.conf ]]; then
        conf_file=/etc/libvirt/virtqemud.conf
    fi
    caps=$(virsh -c qemu:///system capabilities 2>/dev/null || true)
    host_uuid=$(extract_host_uuid <<<"$caps")

    local has_configured_uuid=false
    if [[ -f $conf_file ]] && grep -Eq '^[[:space:]]*host_uuid[[:space:]]*=' "$conf_file"; then
        has_configured_uuid=true
    fi

    if [[ -z $host_uuid || $host_uuid == "00000000-0000-0000-0000-000000000000" ]] || { $is_wsl && ! $has_configured_uuid; }; then
        local new_uuid=""
        if [[ -r /etc/machine-id ]]; then
            local mid
            mid=$(tr -d '[:space:]' </etc/machine-id | tr '[:upper:]' '[:lower:]')
            if [[ $mid =~ ^[0-9a-f]{32}$ ]]; then
                new_uuid="${mid:0:8}-${mid:8:4}-${mid:12:4}-${mid:16:4}-${mid:20:12}"
            fi
        fi
        if [[ -z $new_uuid || $new_uuid == "00000000-0000-0000-0000-000000000000" ]]; then
            new_uuid=$(cat /proc/sys/kernel/random/uuid)
        fi
        [[ -f $conf_file ]] || die "Missing libvirt daemon config: $conf_file"
        if ! $has_configured_uuid; then
            log "Configuring persistent host_uuid in $conf_file..."
            printf '\n# Configured by OpenKVM to keep a stable node UUID across reboots.\nhost_uuid = "%s"\n' "$new_uuid" >> "$conf_file"
            if systemctl is-active --quiet virtqemud.service; then
                systemctl restart virtqemud.service
            elif systemctl is-active --quiet libvirtd.service; then
                systemctl restart libvirtd.service
            fi
        fi
    fi
}

configure_libvirt_runtime() {
    ensure_kvm_permissions

    local aux_sockets=()
    for sock in virtlogd.socket virtlockd.socket; do
        if systemctl cat "$sock" >/dev/null 2>&1; then
            aux_sockets+=("$sock")
        fi
    done
    if ((${#aux_sockets[@]} > 0)); then
        systemctl enable --now "${aux_sockets[@]}"
    fi

    if systemctl cat virtqemud.socket >/dev/null 2>&1 && ! systemctl is-active --quiet libvirtd.socket && ! systemctl is-enabled --quiet libvirtd.socket; then
        systemctl enable --now virtqemud.socket virtnetworkd.socket virtnwfilterd.socket
    else
        systemctl enable --now libvirtd.socket
    fi

    ensure_persistent_host_uuid
}

verify_libvirt_runtime() {
    local tool
    for tool in virsh qemu-img genisoimage virt-customize virt-host-validate qemu-system-x86_64; do
        command -v "$tool" >/dev/null 2>&1 || die "Required virtualization tool missing from PATH: $tool"
    done

    local validate_out
    if ! validate_out=$(virt-host-validate qemu 2>&1); then
        echo "$validate_out" >&2
        die "virt-host-validate qemu failed. Resolve the FAIL item(s) above."
    fi

    virsh -c qemu:///system nodeinfo >/dev/null || die "virsh nodeinfo failed on qemu:///system."

    local caps host_uuid
    caps=$(virsh -c qemu:///system capabilities) || die "virsh capabilities failed on qemu:///system."
    host_uuid=$(extract_host_uuid <<<"$caps")
    if [[ ! $host_uuid =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ || $host_uuid == "00000000-0000-0000-0000-000000000000" ]]; then
        die "libvirt reported an invalid or missing host UUID: '${host_uuid:-empty}'."
    fi
    grep -Eq "<arch name=['\"]x86_64['\"]>" <<<"$caps" || die "libvirt capabilities do not list x86_64 guest architecture."
    grep -Eq "<domain type=['\"]kvm['\"]" <<<"$caps" || die "libvirt capabilities do not report KVM domain acceleration."

    virsh -c qemu:///system domcapabilities --virttype kvm >/dev/null || die "virsh domcapabilities --virttype kvm failed."
    virsh -c qemu:///system net-list --all >/dev/null || die "virsh net-list failed (is virtnetworkd/libvirtd running?)."
    virsh -c qemu:///system nwfilter-dumpxml clean-traffic >/dev/null || die "Missing libvirt clean-traffic nwfilter."
    log "libvirt/KVM runtime verified (host UUID: $host_uuid)."
}

ensure_libguestfs_kernel() {
    # libguestfs builds its appliance from a distro kernel, including on WSL.
    if ! compgen -G '/boot/vmlinuz-*' >/dev/null; then
        local kernel=linux-image-amd64
        if [[ $ID == ubuntu ]]; then kernel=linux-image-virtual; fi
        apt-get install -y --no-install-recommends "$kernel"
    fi
}

run_check_mode() {
    local failures=0
    pass_msg() { echo "[PASS] $*"; }
    info_msg() { echo "[INFO] $*"; }
    warn_msg() { echo "[WARN] $*"; }
    fail_msg() { echo "[FAIL] $*"; failures=$((failures + 1)); }

    check_platform
    pass_msg "Platform: Linux x86_64 (${ID}:${VERSION_ID})"

    if [[ -d /run/systemd/system ]]; then
        pass_msg "Init system: systemd active"
    else
        fail_msg "Init system: systemd is not active (/run/systemd/system missing)"
    fi

    detect_virtualization_context
    if $is_container; then
        fail_msg "$(explain_missing_kvm_hardware)"
    elif $has_vmx || $has_svm; then
        pass_msg "CPU virtualization flags present (vendor=${cpu_vendor:-unknown}, module=${kvm_mod:-kvm}, guest_vm=$is_guest_vm, wsl=$is_wsl)"
    else
        fail_msg "$(explain_missing_kvm_hardware)"
    fi

    if [[ -c /dev/kvm ]]; then
        if [[ $EUID == 0 ]]; then
            if ( exec 8<>/dev/kvm ) 2>/dev/null; then
                pass_msg "/dev/kvm exists and is usable"
            else
                fail_msg "/dev/kvm exists but cannot be opened: $(explain_kvm_module_failure)"
            fi
        elif [[ -r /dev/kvm && -w /dev/kvm ]]; then
            pass_msg "/dev/kvm exists and is accessible by current user"
        else
            info_msg "/dev/kvm exists ($(stat -c '%A %U:%G' /dev/kvm)); run with sudo to test opening /dev/kvm"
        fi
    elif $has_vmx || $has_svm; then
        warn_msg "/dev/kvm is not present yet; install-systemd.sh will attempt 'modprobe kvm' and 'modprobe ${kvm_mod:-kvm}'"
    else
        fail_msg "/dev/kvm is missing"
    fi

    if [[ -c /dev/net/tun ]]; then
        pass_msg "/dev/net/tun exists"
    else
        warn_msg "/dev/net/tun is not present yet (install-systemd.sh will load tun module)"
    fi

    if [[ -c /dev/vhost-net ]]; then
        pass_msg "/dev/vhost-net exists"
    else
        info_msg "/dev/vhost-net not loaded yet (optional acceleration; install-systemd.sh attempts modprobe vhost_net)"
    fi

    if command -v virsh >/dev/null 2>&1 && command -v qemu-system-x86_64 >/dev/null 2>&1; then
        info_msg "libvirt/QEMU binaries detected; checking runtime status..."
        if [[ $EUID == 0 ]]; then
            if virsh -c qemu:///system nodeinfo >/dev/null 2>&1; then
                pass_msg "virsh -c qemu:///system nodeinfo succeeded"
                local caps host_uuid
                caps=$(virsh -c qemu:///system capabilities 2>/dev/null || true)
                host_uuid=$(extract_host_uuid <<<"$caps")
                if [[ $host_uuid =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ && $host_uuid != "00000000-0000-0000-0000-000000000000" ]]; then
                    pass_msg "libvirt host UUID: $host_uuid"
                else
                    fail_msg "libvirt host UUID missing or all-zero"
                fi
                if grep -Eq "<arch name=['\"]x86_64['\"]>" <<<"$caps" && grep -Eq "<domain type=['\"]kvm['\"]" <<<"$caps"; then
                    pass_msg "libvirt capabilities include x86_64 KVM"
                else
                    fail_msg "libvirt capabilities do not include x86_64 KVM"
                fi
                if virsh -c qemu:///system nwfilter-dumpxml clean-traffic >/dev/null 2>&1; then
                    pass_msg "libvirt nwfilter clean-traffic is available"
                else
                    fail_msg "libvirt nwfilter clean-traffic is missing"
                fi
            else
                warn_msg "libvirt installed, but qemu:///system is not reachable yet (service/socket may not be started)"
            fi
        else
            info_msg "Run 'sudo bash deploy/install-systemd.sh --check' to verify root qemu:///system libvirt access"
        fi
    else
        info_msg "libvirt/QEMU not installed yet; run 'sudo bash deploy/install-systemd.sh --virt-only' or 'sudo bash deploy/install-systemd.sh'"
    fi

    if ((failures > 0)); then
        echo "OpenKVM check finished with $failures failure(s)." >&2
        exit 1
    fi
    echo "OpenKVM virtualization check passed."
}

if [[ $mode == check ]]; then
    run_check_mode
    exit 0
fi

check_platform
repo=$(cd "$(dirname "$0")/.." && pwd)
cd /
exec 9>/run/lock/openkvm-native-install.lock
flock -n 9 || die "Another OpenKVM installation is running."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

prepare_kvm_runtime

if [[ $mode == install && ! -f $conf/install.env ]]; then
    for path in "$base" "$site" "$unit" "$data" "$conf/openkvm.json"; do
        [[ ! -e $path && ! -L $path ]] || die "Existing unmanaged path: $path"
    done
    api=${OPENKVM_API_PORT:-8080}
    web=${OPENKVM_WEB_PORT:-8088}
    for port in "$api" "$web"; do
        [[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || die "Invalid port: $port"
    done
    [[ $api != "$web" ]] || die "API and Web ports must differ."
    if command -v ss >/dev/null 2>&1; then
        for port in "$api" "$web"; do
            listeners=$(ss -H -ltn "sport = :$port")
            [[ -z $listeners ]] || die "Port $port is occupied. Set OPENKVM_API_PORT and OPENKVM_WEB_PORT."
        done
    fi
fi

virt_packages=(
    libvirt-daemon-system
    libvirt-clients
    qemu-system-x86
    qemu-utils
    dnsmasq-base
    genisoimage
    guestfs-tools
    openssh-client
    netcat-openbsd
    iptables
    nftables
    iproute2
    iputils-ping
    openvswitch-common
    ovn-common
    acl
)

export DEBIAN_FRONTEND=noninteractive
log "Updating APT package index..."
apt-get update

if [[ $mode == virt-only ]]; then
    log "Installing libvirt, QEMU/KVM and runtime tools..."
    apt-get install -y --no-install-recommends "${virt_packages[@]}"
    ensure_libguestfs_kernel
    configure_libvirt_runtime
    verify_libvirt_runtime
    log "Virtualization and libvirt runtime environment is ready."
    exit 0
fi

apt-get install -y --no-install-recommends ca-certificates curl postgresql-common
if ! apt-cache show postgresql-18 >/dev/null 2>&1; then
    # Use the scoped upstream key distributed by postgresql-common.
    key=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
    [[ -s $key ]] || die "Missing PGDG archive key: $key"
    echo "deb [signed-by=$key] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > "$work/pgdg.list"
    pgsource=/etc/apt/sources.list.d/openkvm-pgdg.list
    if [[ -e $pgsource ]]; then
        cmp -s "$work/pgdg.list" "$pgsource" || die "Conflicting APT source: $pgsource"
    else
        install -m 0644 "$work/pgdg.list" "$pgsource"
    fi
    apt-get update
fi

log "Installing PostgreSQL 18, Nginx, libvirt, QEMU/KVM and runtime tools..."
apt-get install -y --no-install-recommends postgresql-18 nginx openssl gettext-base xz-utils "${virt_packages[@]}"

if [[ ! -f $conf/install.env ]]; then
    for port in "$api" "$web"; do
        listeners=$(ss -H -ltn "sport = :$port")
        [[ -z $listeners ]] || die "Port $port is occupied. Set OPENKVM_API_PORT and OPENKVM_WEB_PORT."
    done
fi

ensure_libguestfs_kernel
configure_libvirt_runtime
verify_libvirt_runtime

# Keep pinned build tools private. Verify each archive before extraction.
tools=/var/cache/openkvm-installer
install -d -m 0700 "$tools"
toolchain() {
    local url=$1 digest=$2 archive="$tools/${1##*/}"
    if [[ ! -f $archive ]] || ! echo "$digest  $archive" | sha256sum --check --status; then
        curl -fLsS --retry 3 --retry-all-errors --connect-timeout 15 "$url" -o "$work/download"
        echo "$digest  $work/download" | sha256sum --check --status || die "Checksum failed: $url"
        install -m 0600 "$work/download" "$archive"
    fi
    tar -xf "$archive" -C "$work"
}
toolchain https://dl.google.com/go/go1.27.4.linux-amd64.tar.gz 7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840
toolchain https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz 6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6
export PATH="$work/go/bin:$work/node-v24.22.1-linux-x64/bin:$PATH"
mkdir -p "$work/build/bin" "$work/web"
CGO_ENABLED=0 go -C "$repo/service" build -trimpath -o "$work/build/bin/" ./cmd/openkvm ./cmd/openkvm-migrate
tar -C "$repo/web" --exclude='./node_modules' --exclude='./dist' -cf - . | tar -C "$work/web" -xf -
(cd "$work/web" && npm ci --no-fund --no-audit && npm run build)
mv "$work/web/dist" "$work/build/web"

if [[ ! -f /etc/postgresql/18/main/postgresql.conf ]]; then
    pg_createcluster 18 main
fi
systemctl enable --now postgresql@18-main.service
pgport=$(pg_lsclusters -h 18 main | awk '{print $3}')
pgadmin() { runuser -u postgres -- /usr/lib/postgresql/18/bin/psql -XAtq -v ON_ERROR_STOP=1 -h /var/run/postgresql -p "$pgport" -d postgres "$@"; }
role=$(pgadmin -c "SELECT rolname FROM pg_roles WHERE rolname='openkvm_native'")
owner=$(pgadmin -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='openkvm_native'")
if [[ ! -f $conf/install.env ]]; then
    [[ -z $role && -z $owner ]] || die "PostgreSQL already has an unmanaged openkvm_native role or database."
    install -d -m 0700 "$conf"
    password=$(openssl rand -hex 32)
    cat > "$work/install.env" <<EOF
PGPASSWORD=$password
OPENKVM_DATABASE_URL=postgresql://openkvm_native@127.0.0.1:$pgport/openkvm_native?sslmode=disable
OPENKVM_DATA_DIR=$data
OPENKVM_LISTEN=127.0.0.1:$api
OPENKVM_API_PORT=$api
OPENKVM_WEB_PORT=$web
EOF
    install -m 0600 "$work/install.env" "$conf/install.env.new"
    mv -T "$conf/install.env.new" "$conf/install.env"
fi
# Read the root-owned file also consumed by systemd. Keep secrets out of argv.
set -a
. "$conf/install.env"
set +a
if [[ -z $role ]]; then
    pgadmin <<'SQL'
\getenv pw PGPASSWORD
CREATE ROLE openkvm_native LOGIN PASSWORD :'pw';
SQL
fi
appsql() { /usr/lib/postgresql/18/bin/psql -XAtq -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$pgport" -U openkvm_native "$@"; }
appsql -d postgres -c 'SELECT 1' >/dev/null
if [[ -z $owner ]]; then
    pgadmin -c 'CREATE DATABASE openkvm_native OWNER openkvm_native'
elif [[ $owner != openkvm_native ]]; then
    die "Unexpected database owner: $owner"
fi
appsql -d openkvm_native -f "$repo/service/init.sql" >/dev/null
unset PGPASSWORD

install -d -m 0711 "$data" "$data/objects"
if [[ -n $qemu_user ]]; then
    runuser -u "$qemu_user" -- test -x "$data/objects" ||
        die "QEMU user ($qemu_user) cannot traverse $data/objects. Check parent directory permissions or grant --x ACL."
fi
install -d -m 0755 "$base/releases"
release=$(mktemp -d "$base/releases/build-XXXXXXXX")
cp -R "$work/build/." "$release/"
chmod -R a+rX "$release"
ln -sfnT "$release" "$base/current.new"
mv -Tf "$base/current.new" "$base/current"
check_default_site=no
if [[ ! -e $site && -f $conf/nginx-site.saved ]]; then
    mv -T "$conf/nginx-site.saved" "$site"
fi
export OPENKVM_WEB_BIND_ADDRESS=127.0.0.1 OPENKVM_WEB_SSL='' OPENKVM_WEB_TLS_DIRECTIVES=''
# Only expand deployment settings. Leave Nginx variables such as $uri intact.
# shellcheck disable=SC2016
fields='${OPENKVM_WEB_BIND_ADDRESS}${OPENKVM_WEB_PORT}${OPENKVM_WEB_SSL}${OPENKVM_WEB_TLS_DIRECTIVES}${OPENKVM_API_PORT}'
sed "s|root /usr/share/nginx/html;|root $base/current/web;|" "$repo/deploy/nginx.conf.template" |
    envsubst "$fields" > "$work/site"
# Recognize the previous stock template without overwriting operator customizations.
sed '/^map /,/^}/d; /proxy_set_header Upgrade /d; /proxy_set_header Connection /d' "$work/site" > "$work/previous-site"
if [[ ! -e $site ]]; then
    check_default_site=yes
    install -m 0644 "$work/site" "$site"
elif cmp -s "$site" "$work/previous-site"; then
    install -m 0644 "$work/site" "$site"
    if ! nginx -t; then
        install -m 0644 "$work/previous-site" "$site"
        die "Could not enable WebSocket forwarding. Previous site restored."
    fi
elif ! grep -Eiq 'proxy_set_header[[:space:]]+Upgrade' "$site"; then
    echo "Custom Nginx site retained. Configure WebSocket forwarding for noVNC as described in docs/images.md."
fi
nginx -t
install -m 0644 "$repo/deploy/openkvm-api.service" "$unit"
systemctl daemon-reload
systemctl enable openkvm-api.service nginx.service
systemctl restart openkvm-api.service
probe=(curl -fsS --noproxy '*' --max-time 5 --retry 15 --retry-connrefused --retry-delay 1)
"${probe[@]}" "http://127.0.0.1:$OPENKVM_API_PORT/healthz" >/dev/null || die "Check journalctl -u openkvm-api.service."
systemctl reload-or-restart nginx.service
if [[ $check_default_site == yes ]]; then
    url="http://127.0.0.1:$OPENKVM_WEB_PORT"
    "${probe[@]}" "$url/healthz" >/dev/null
    "${probe[@]}" "$url/" -o "$work/index.html"
    cmp "$base/current/web/index.html" "$work/index.html" || die "Nginx did not serve the built frontend."
    echo "OpenKVM ready: $url"
else
    echo "OpenKVM ready. Web listener configuration: $site"
fi
