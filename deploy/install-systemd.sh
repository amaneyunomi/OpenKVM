#!/usr/bin/env bash
# Install the native, single-host OpenKVM stack from this checkout.
# Supports KVM hardware virtualization gating, multi-distro package manager
# detection, and direct official binary package fallback when a package manager
# is unavailable or missing required components.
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
  (default)    Check KVM virtualization, detect distro & package manager, install
               KVM/libvirt/QEMU (falling back to direct binary download when
               needed), PostgreSQL 18 (or bbolt if unavailable), Nginx, and
               build/start the OpenKVM stack.
  --virt-only  Check KVM virtualization and install/configure/verify only the
               KVM/libvirt/QEMU runtime environment (for Compose hosts or compute nodes).
  --check      Inspect virtualization conditions, distro/package manager, and
               current libvirt readiness without modifying the host.
  --help, -h   Show this help message.

Environment variables (first native install only):
  OPENKVM_API_PORT             Loopback port for openkvm API (default: 8080)
  OPENKVM_WEB_PORT             Loopback port for Nginx web UI (default: 8088)
  OPENKVM_DB_BACKEND           auto (default), postgres, or bbolt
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
runtime_dir=$base/runtime
runtime_root=$runtime_dir/rootfs
conf=/etc/openkvm-native
data=/var/lib/openkvm-native
site=/etc/nginx/conf.d/openkvm-native.conf
unit=/etc/systemd/system/openkvm-api.service
tools=/var/cache/openkvm-installer
pkg_cache=$tools/pkgs
wrapper_marker='# managed-by: openkvm-installer'

# Overridable paths for non-destructive testing.
CPUINFO_PATH=${OPENKVM_CPUINFO_PATH:-/proc/cpuinfo}
KVM_DEV_PATH=${OPENKVM_KVM_DEV_PATH:-/dev/kvm}
FORCE_BINARY_FALLBACK=${OPENKVM_FORCE_BINARY_FALLBACK:-}

DISTRO_ID=unknown
DISTRO_LIKE=""
DISTRO_VERSION=unknown
DISTRO_MAJOR=""
DISTRO_CODENAME=""
DISTRO_NAME="Unknown Linux"
PKG_MGR=none
DB_BACKEND=postgres

cpu_vendor=""
has_vmx=false
has_svm=false
kvm_mod=""
is_guest_vm=false
is_wsl=false
is_container=false
qemu_user=""

# ---------------------------------------------------------------------------
# Distro & package manager detection
# ---------------------------------------------------------------------------

detect_distro_and_pkg_mgr() {
    local os_release=""
    if [[ -r /etc/os-release ]]; then
        os_release=/etc/os-release
    elif [[ -r /usr/lib/os-release ]]; then
        os_release=/usr/lib/os-release
    fi
    if [[ -n $os_release ]]; then
        # Read key fields without clobbering installer variables.
        DISTRO_ID=$(awk -F= '/^ID=/{gsub(/^"|"$/,"",$2); print tolower($2); exit}' "$os_release")
        DISTRO_LIKE=$(awk -F= '/^ID_LIKE=/{gsub(/^"|"$/,"",$2); print tolower($2); exit}' "$os_release")
        DISTRO_VERSION=$(awk -F= '/^VERSION_ID=/{gsub(/^"|"$/,"",$2); print $2; exit}' "$os_release")
        DISTRO_CODENAME=$(awk -F= '/^VERSION_CODENAME=/{gsub(/^"|"$/,"",$2); print tolower($2); exit}' "$os_release")
        DISTRO_NAME=$(awk -F= '/^PRETTY_NAME=/{gsub(/^"|"$/,"",$2); print $2; exit}' "$os_release")
    elif [[ -r /etc/redhat-release ]]; then
        DISTRO_NAME=$(head -n 1 /etc/redhat-release)
        DISTRO_ID=rhel
        DISTRO_VERSION=$(grep -oE '[0-9]+(\.[0-9]+)?' /etc/redhat-release | head -n 1 || true)
    elif command -v lsb_release >/dev/null 2>&1; then
        DISTRO_ID=$(lsb_release -is 2>/dev/null | tr '[:upper:]' '[:lower:]' || echo unknown)
        DISTRO_VERSION=$(lsb_release -rs 2>/dev/null || echo unknown)
        DISTRO_CODENAME=$(lsb_release -cs 2>/dev/null | tr '[:upper:]' '[:lower:]' || echo "")
        DISTRO_NAME=$(lsb_release -ds 2>/dev/null | tr -d '"' || echo "Linux")
    fi

    [[ -n $DISTRO_ID ]] || DISTRO_ID=unknown
    [[ -n $DISTRO_VERSION ]] || DISTRO_VERSION=unknown
    [[ -n $DISTRO_NAME ]] || DISTRO_NAME="${DISTRO_ID} ${DISTRO_VERSION}"
    DISTRO_MAJOR=${DISTRO_VERSION%%.*}
    if [[ ! $DISTRO_MAJOR =~ ^[0-9]+$ ]]; then
        DISTRO_MAJOR=""
    fi

    if [[ -n ${OPENKVM_PKG_MGR:-} ]]; then
        PKG_MGR=$OPENKVM_PKG_MGR
    else
        local match=" $DISTRO_ID $DISTRO_LIKE "
        case "$match" in
            *" ubuntu "*|*" debian "*|*" linuxmint "*|*" pop "*|*" kali "*|*" deepin "*|*" uos "*)
                if command -v apt-get >/dev/null 2>&1; then PKG_MGR=apt; fi
                ;;
            *" rhel "*|*" rocky "*|*" almalinux "*|*" centos "*|*" fedora "*|*" ol "*|*" openeuler "*|*" anolis "*|*" opencloudos "*|*" alinux "*|*" tencentos "*|*" amzn "*)
                if command -v dnf >/dev/null 2>&1; then
                    PKG_MGR=dnf
                elif command -v yum >/dev/null 2>&1; then
                    PKG_MGR=yum
                fi
                ;;
            *" opensuse"*|*" sles "*|*" sled "*|*" suse "*)
                if command -v zypper >/dev/null 2>&1; then PKG_MGR=zypper; fi
                ;;
            *" arch "*|*" manjaro "*|*" endeavouros "*)
                if command -v pacman >/dev/null 2>&1; then PKG_MGR=pacman; fi
                ;;
            *" alpine "*)
                if command -v apk >/dev/null 2>&1; then PKG_MGR=apk; fi
                ;;
        esac
        # Final command-based fallback for derivative distros without standard ID_LIKE.
        if [[ $PKG_MGR == none ]]; then
            for candidate in apt-get:apt dnf:dnf yum:yum zypper:zypper pacman:pacman apk:apk; do
                if command -v "${candidate%%:*}" >/dev/null 2>&1; then
                    PKG_MGR=${candidate##*:}
                    break
                fi
            done
        fi
    fi

    if [[ $PKG_MGR != none && $PKG_MGR != apt && $PKG_MGR != dnf && $PKG_MGR != yum && $PKG_MGR != zypper && $PKG_MGR != pacman && $PKG_MGR != apk ]]; then
        PKG_MGR=none
    fi
}

check_platform() {
    if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
        die "当前系统 ($(uname -s)/$(uname -m)) 不受支持；OpenKVM 需要 Linux x86_64 (amd64) 且支持 KVM 硬件虚拟化，无法部署本项目。"
    fi
    detect_distro_and_pkg_mgr
    if [[ $mode != check ]]; then
        [[ $EUID == 0 ]] || die "Run with sudo."
        [[ -d /run/systemd/system ]] || die "Requires systemd as the active init system."
    fi
}

# ---------------------------------------------------------------------------
# KVM hardware virtualization detection
# ---------------------------------------------------------------------------

detect_virtualization_context() {
    [[ -r $CPUINFO_PATH ]] || die "Cannot read $CPUINFO_PATH."
    cpu_vendor=$(awk -F': *' '/^vendor_id/{print $2; exit}' "$CPUINFO_PATH" || true)
    local flags
    flags=$(awk -F': *' '/^flags/{print $2; exit}' "$CPUINFO_PATH" || true)

    has_vmx=false
    has_svm=false
    kvm_mod=""
    is_guest_vm=false
    is_wsl=false
    is_container=false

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
    if [[ -f /.dockerenv || -f /run/.containerenv ]]; then
        is_container=true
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
    echo "错误：当前宿主机不支持 KVM 硬件虚拟化，无法部署本项目。(This host does not support KVM hardware virtualization; OpenKVM cannot be deployed.)"
    if $is_container; then
        echo "原因：当前运行在容器环境中，请改用支持硬件虚拟化的物理机或虚拟机宿主机。"
    elif $is_wsl; then
        echo "原因：WSL2 未暴露 vmx/svm 虚拟化指令集。请在 BIOS/UEFI 开启 VT-x/AMD-V，并在 %USERPROFILE%\\.wslconfig 设置 nestedVirtualization=true 后执行 wsl --shutdown。"
    elif $is_guest_vm; then
        echo "原因：当前虚拟机未暴露 CPU 虚拟化标志 (vmx/svm)。请在上层宿主机开启嵌套虚拟化（如 host-passthrough）。"
    else
        echo "原因：CPU 未报告 Intel VT-x (vmx) 或 AMD-V (svm) 虚拟化标志。请在 BIOS/UEFI 中启用虚拟化技术。"
    fi
}

explain_kvm_module_failure() {
    local dmesg_hint=""
    if command -v dmesg >/dev/null 2>&1; then
        dmesg_hint=$(dmesg 2>/dev/null | grep -iE 'kvm|vmx|svm' | tail -n 5 || true)
    fi
    echo "错误：当前宿主机不支持 KVM 硬件虚拟化或 $KVM_DEV_PATH 不可用，无法部署本项目。(KVM device $KVM_DEV_PATH is unavailable; OpenKVM cannot be deployed.)"
    if [[ $dmesg_hint == *"disabled by bios"* || $dmesg_hint == *"disabled by BIOS"* ]]; then
        echo "原因：BIOS/UEFI 禁用了硬件虚拟化（$kvm_mod），请在固件设置中开启 VT-x / AMD-V。"
        return
    fi
    if $is_wsl; then
        echo "原因：WSL2 中无法初始化 $KVM_DEV_PATH，请确认已开启 nestedVirtualization=true 和 BIOS 虚拟化。"
        return
    fi
    if $is_guest_vm; then
        echo "原因：虚拟机内无法加载 KVM ($kvm_mod)，请确认上层宿主机已启用嵌套虚拟化 (nested=1)。"
        return
    fi
    echo "原因：无法初始化 $KVM_DEV_PATH (${kvm_mod:-kvm})，请检查 BIOS/UEFI 设置以及是否有其他虚拟化平台占用了 VT-x/AMD-V。"
}

persist_kvm_modules() {
    local conf_file=/etc/modules-load.d/openkvm-kvm.conf
    local mod candidates=(kvm)
    [[ -n $kvm_mod ]] && candidates+=("$kvm_mod")
    candidates+=(tun vhost_net)

    local persist=()
    for mod in "${candidates[@]}"; do
        if command -v modinfo >/dev/null 2>&1 && modinfo "$mod" >/dev/null 2>&1; then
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
    if $is_container || { ! $has_vmx && ! $has_svm; }; then
        die "$(explain_missing_kvm_hardware)"
    fi

    if [[ ! -c $KVM_DEV_PATH ]]; then
        log "Attempting to load KVM kernel modules (${kvm_mod:-kvm})..."
        if command -v modprobe >/dev/null 2>&1; then
            modprobe kvm 2>/dev/null || true
            if [[ -n $kvm_mod ]]; then
                modprobe "$kvm_mod" 2>/dev/null || true
            fi
        fi
        if command -v udevadm >/dev/null 2>&1; then
            udevadm settle --timeout=5 2>/dev/null || true
        fi
        if [[ ! -c $KVM_DEV_PATH ]]; then
            die "$(explain_kvm_module_failure)"
        fi
    fi

    if ! ( exec 8<>"$KVM_DEV_PATH" ) 2>/dev/null; then
        die "$(explain_kvm_module_failure)"
    fi

    if [[ ! -c /dev/net/tun ]]; then
        log "Loading tun kernel module..."
        command -v modprobe >/dev/null 2>&1 && modprobe tun 2>/dev/null || true
        if command -v udevadm >/dev/null 2>&1; then
            udevadm settle --timeout=5 2>/dev/null || true
        fi
        [[ -c /dev/net/tun ]] || die "Required device /dev/net/tun is unavailable."
    fi

    if [[ ! -c /dev/vhost-net ]]; then
        command -v modprobe >/dev/null 2>&1 && modprobe vhost_net 2>/dev/null || true
    fi
    if [[ ! -c /dev/vhost-net ]]; then
        warn "/dev/vhost-net is unavailable; QEMU will run without vhost-net acceleration."
    fi

    persist_kvm_modules
    log "Virtualization preflight passed (CPU: ${cpu_vendor:-unknown}, module: ${kvm_mod:-kvm}, $KVM_DEV_PATH usable)."
    log "Detected distro: ${DISTRO_NAME} (id=${DISTRO_ID}, version=${DISTRO_VERSION}, pkg_mgr=${PKG_MGR})."
}

# ---------------------------------------------------------------------------
# Package manager installation (best-effort; missing items fall back to direct
# official binary package downloads)
# ---------------------------------------------------------------------------

apt_install_best_effort() {
    local pkgs=("$@")
    ((${#pkgs[@]} > 0)) || return 0
    if apt-get install -y --no-install-recommends "${pkgs[@]}"; then
        return 0
    fi
    warn "Batch APT install failed; retrying packages individually so missing ones can use binary fallback..."
    local pkg
    for pkg in "${pkgs[@]}"; do
        if ! apt-get install -y --no-install-recommends "$pkg" >/dev/null 2>&1; then
            warn "APT package unavailable or failed: $pkg (will attempt binary fallback if required)."
        fi
    done
}

rpm_install_best_effort() {
    local mgr=$1
    shift
    local pkgs=("$@")
    ((${#pkgs[@]} > 0)) || return 0
    if "$mgr" install -y "${pkgs[@]}"; then
        return 0
    fi
    warn "Batch $mgr install failed; retrying packages individually..."
    local pkg
    for pkg in "${pkgs[@]}"; do
        if ! "$mgr" install -y "$pkg" >/dev/null 2>&1; then
            warn "$mgr package unavailable or failed: $pkg (will attempt binary fallback if required)."
        fi
    done
}

install_packages_via_mgr() {
    case "$PKG_MGR" in
        apt)
            export DEBIAN_FRONTEND=noninteractive
            log "Updating APT package index for ${DISTRO_NAME}..."
            apt-get update || warn "apt-get update returned non-zero; continuing with cached index / binary fallback."
            local virt_pkgs=(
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
                ca-certificates
                curl
                xz-utils
                binutils
                tar
            )
            if [[ $mode == virt-only ]]; then
                log "Installing KVM/libvirt/QEMU packages via apt..."
                apt_install_best_effort "${virt_pkgs[@]}"
                return 0
            fi
            apt_install_best_effort ca-certificates curl postgresql-common
            if ! apt-cache show postgresql-18 >/dev/null 2>&1 && [[ -s /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc && -n $DISTRO_CODENAME ]]; then
                local key=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
                local pgsource=/etc/apt/sources.list.d/openkvm-pgdg.list
                echo "deb [signed-by=$key] https://apt.postgresql.org/pub/repos/apt ${DISTRO_CODENAME}-pgdg main" > "$work/pgdg.list"
                if [[ -e $pgsource ]]; then
                    cmp -s "$work/pgdg.list" "$pgsource" || warn "Conflicting APT source kept: $pgsource"
                else
                    install -m 0644 "$work/pgdg.list" "$pgsource"
                fi
                apt-get update || warn "PGDG apt-get update failed; will check available PostgreSQL packages."
            fi
            log "Installing PostgreSQL 18, Nginx, libvirt, QEMU/KVM and runtime tools via apt..."
            apt_install_best_effort postgresql-18 nginx openssl gettext-base "${virt_pkgs[@]}"
            ;;
        dnf|yum)
            log "Installing KVM/libvirt/QEMU packages via $PKG_MGR for ${DISTRO_NAME}..."
            local virt_pkgs=(
                libvirt
                libvirt-daemon-kvm
                libvirt-client
                qemu-kvm
                qemu-img
                dnsmasq
                genisoimage
                xorriso
                libguestfs-tools-c
                guestfs-tools
                openssh-clients
                nmap-ncat
                iptables
                nftables
                iproute
                iputils
                openvswitch
                ovn
                acl
                ca-certificates
                curl
                xz
                cpio
                rpm
                tar
                python3
            )
            if [[ $mode == virt-only ]]; then
                rpm_install_best_effort "$PKG_MGR" "${virt_pkgs[@]}"
                return 0
            fi
            local web_pkgs=(nginx openssl gettext "${virt_pkgs[@]}")
            # Prefer PostgreSQL 18 when already present in repositories or PGDG.
            rpm_install_best_effort "$PKG_MGR" "${web_pkgs[@]}" postgresql18-server postgresql18
            if ! command -v psql >/dev/null 2>&1 && [[ ! -x /usr/pgsql-18/bin/psql ]]; then
                rpm_install_best_effort "$PKG_MGR" postgresql-server postgresql
            fi
            ;;
        zypper)
            log "Installing KVM/libvirt/QEMU packages via zypper for ${DISTRO_NAME}..."
            zypper --non-interactive refresh || warn "zypper refresh failed; continuing."
            local virt_pkgs=(
                libvirt
                libvirt-client
                qemu-x86
                qemu-tools
                dnsmasq
                mkisofs
                guestfs-tools
                openssh-clients
                netcat-openbsd
                iptables
                nftables
                iproute2
                iputils
                openvswitch
                ovn
                acl
                ca-certificates
                curl
                xz
                tar
                python3
            )
            local all_pkgs=("${virt_pkgs[@]}")
            if [[ $mode != virt-only ]]; then
                all_pkgs+=(nginx openssl gettext-runtime postgresql18-server postgresql18)
            fi
            local pkg
            for pkg in "${all_pkgs[@]}"; do
                zypper --non-interactive install --no-recommends "$pkg" >/dev/null 2>&1 ||
                    warn "zypper package unavailable or failed: $pkg"
            done
            ;;
        pacman)
            log "Installing KVM/libvirt/QEMU packages via pacman for ${DISTRO_NAME}..."
            pacman -Sy --noconfirm >/dev/null 2>&1 || warn "pacman -Sy failed; continuing."
            local virt_pkgs=(
                libvirt
                qemu-full
                qemu-img
                dnsmasq
                cdrtools
                guestfs-tools
                openssh
                openbsd-netcat
                iptables
                nftables
                iproute2
                iputils
                openvswitch
                acl
                ca-certificates
                curl
                xz
                tar
                python
            )
            local all_pkgs=("${virt_pkgs[@]}")
            if [[ $mode != virt-only ]]; then
                all_pkgs+=(nginx openssl gettext postgresql)
            fi
            local pkg
            for pkg in "${all_pkgs[@]}"; do
                pacman -S --needed --noconfirm "$pkg" >/dev/null 2>&1 ||
                    warn "pacman package unavailable or failed: $pkg"
            done
            ;;
        apk)
            log "Installing KVM/libvirt/QEMU packages via apk for ${DISTRO_NAME}..."
            apk update >/dev/null 2>&1 || warn "apk update failed; continuing."
            local virt_pkgs=(
                libvirt-daemon
                libvirt-client
                qemu-system-x86_64
                qemu-img
                dnsmasq
                cdrkit
                openssh-client
                netcat-openbsd
                iptables
                nftables
                iproute2
                iputils
                openvswitch
                acl
                ca-certificates
                curl
                xz
                tar
                python3
            )
            local all_pkgs=("${virt_pkgs[@]}")
            if [[ $mode != virt-only ]]; then
                all_pkgs+=(nginx openssl gettext postgresql18 postgresql18-client)
            fi
            local pkg
            for pkg in "${all_pkgs[@]}"; do
                apk add --no-cache "$pkg" >/dev/null 2>&1 ||
                    warn "apk package unavailable or failed: $pkg"
            done
            ;;
        none)
            warn "No supported package manager detected for ${DISTRO_NAME}; using direct official binary package fallback."
            ;;
    esac
}

# ---------------------------------------------------------------------------
# Direct official binary package download & extraction fallback
# ---------------------------------------------------------------------------

force_fallback_for() {
    local target=$1
    [[ -n $FORCE_BINARY_FALLBACK ]] || return 1
    local IFS=',' item
    for item in $FORCE_BINARY_FALLBACK; do
        if [[ $item == "$target" ]]; then
            return 0
        fi
    done
    return 1
}

fetch_url() {
    local url=$1 out=$2
    if command -v curl >/dev/null 2>&1; then
        curl -fLsS --retry 3 --retry-all-errors --connect-timeout 15 "$url" -o "$out"
    elif command -v wget >/dev/null 2>&1; then
        wget -q -T 15 -t 3 -O "$out" "$url"
    elif command -v python3 >/dev/null 2>&1; then
        python3 - "$url" "$out" <<'PY'
import sys, urllib.request
urllib.request.urlretrieve(sys.argv[1], sys.argv[2])
PY
    else
        return 1
    fi
}

# Python helper that downloads a distro binary package (.deb/.rpm/.apk) into
# /opt/openkvm-native/runtime/rootfs, pulls any missing shared library packages
# reported by ldd (depth <= 3), and emits /usr/local/bin/<cmd> wrappers.
fallback_download_binary() {
    local cmd_name=$1 pkg_deb=$2 pkg_rpm=$3 pkg_apk=$4
    install -d -m 0755 "$runtime_root" /usr/local/bin
    install -d -m 0700 "$pkg_cache"

    if ! command -v python3 >/dev/null 2>&1; then
        warn "python3 unavailable for repository index parsing; cannot auto-download binary package for $cmd_name."
        return 1
    fi

    log "Binary fallback: downloading official package for '$cmd_name' (distro=${DISTRO_ID}:${DISTRO_VERSION})..."
    OPENKVM_RUNTIME_ROOT="$runtime_root" \
    OPENKVM_PKG_CACHE="$pkg_cache" \
    OPENKVM_DISTRO_ID="$DISTRO_ID" \
    OPENKVM_DISTRO_LIKE="$DISTRO_LIKE" \
    OPENKVM_DISTRO_VERSION="$DISTRO_VERSION" \
    OPENKVM_DISTRO_MAJOR="$DISTRO_MAJOR" \
    OPENKVM_DISTRO_CODENAME="$DISTRO_CODENAME" \
    python3 - "$cmd_name" "$pkg_deb" "$pkg_rpm" "$pkg_apk" <<'PY'
import gzip, io, os, re, shutil, subprocess, sys, tarfile, urllib.request
import xml.etree.ElementTree as ET

cmd_name, pkg_deb, pkg_rpm, pkg_apk = sys.argv[1:5]
root = os.environ["OPENKVM_RUNTIME_ROOT"]
cache = os.environ["OPENKVM_PKG_CACHE"]
distro_id = os.environ.get("OPENKVM_DISTRO_ID", "unknown")
distro_like = os.environ.get("OPENKVM_DISTRO_LIKE", "")
distro_major = os.environ.get("OPENKVM_DISTRO_MAJOR", "")
codename = os.environ.get("OPENKVM_DISTRO_CODENAME", "")
marker = "# managed-by: openkvm-installer"

def dl(url, dest):
    req = urllib.request.Request(url, headers={"User-Agent": "openkvm-installer/1.0"})
    with urllib.request.urlopen(req, timeout=30) as resp, open(dest, "wb") as f:
        shutil.copyfileobj(resp, f)

def extract_deb(deb_path):
    if shutil.which("dpkg-deb"):
        subprocess.run(["dpkg-deb", "-x", deb_path, root], check=True)
        return
    if shutil.which("ar"):
        names = subprocess.check_output(["ar", "t", deb_path], text=True).splitlines()
        data_member = next((n for n in names if n.startswith("data.tar")), None)
        if not data_member:
            raise RuntimeError(f"no data.tar.* in {deb_path}")
        proc = subprocess.Popen(["ar", "p", deb_path, data_member], stdout=subprocess.PIPE)
        subprocess.run(["tar", "-x", "-C", root], stdin=proc.stdout, check=True)
        proc.wait()
        if proc.returncode != 0:
            raise RuntimeError("ar extraction failed")
        return
    raise RuntimeError("neither dpkg-deb nor ar available to extract .deb")

def deb_repo_config():
    if distro_id == "ubuntu" or "ubuntu" in distro_like:
        suite = codename or "noble"
        return ("http://archive.ubuntu.com/ubuntu", [suite, f"{suite}-updates", f"{suite}-security"], ["main", "universe"])
    # Debian and generic glibc Linux distros fall back to Debian stable/bookworm amd64 binaries.
    suite = codename if distro_id == "debian" and codename else "bookworm"
    return ("https://deb.debian.org/debian", [suite], ["main"])

def load_deb_index():
    mirror, suites, comps = deb_repo_config()
    pkgs = {}
    for suite in suites:
        for comp in comps:
            idx_url = f"{mirror}/dists/{suite}/{comp}/binary-amd64/Packages.gz"
            idx_file = os.path.join(cache, f"deb-{suite}-{comp}.Packages.gz")
            if not os.path.exists(idx_file):
                try:
                    dl(idx_url, idx_file)
                except Exception:
                    continue
            try:
                with gzip.open(idx_file, "rt", encoding="utf-8", errors="replace") as f:
                    cur = {}
                    for line in f:
                        line = line.rstrip("\n")
                        if not line:
                            name = cur.get("Package")
                            fn = cur.get("Filename")
                            if name and fn and name not in pkgs:
                                pkgs[name] = (f"{mirror}/{fn}", cur.get("Depends", ""))
                            cur = {}
                        elif line.startswith(("Package: ", "Filename: ", "Depends: ")):
                            k, v = line.split(": ", 1)
                            cur[k] = v
                    if cur.get("Package") and cur.get("Filename") and cur["Package"] not in pkgs:
                        pkgs[cur["Package"]] = (f"{mirror}/{cur['Filename']}", cur.get("Depends", ""))
            except Exception:
                continue
    return pkgs

def install_deb_tree(pkg_name):
    idx = load_deb_index()
    if not idx:
        raise RuntimeError("could not load Debian/Ubuntu package index")
    seen = set()
    def fetch_pkg(name, depth=0):
        if name in seen or depth > 3 or name not in idx:
            return
        seen.add(name)
        url, _ = idx[name]
        dest = os.path.join(cache, os.path.basename(url))
        if not os.path.exists(dest):
            print(f"OpenKVM:   fetching {url}")
            dl(url, dest)
        extract_deb(dest)
    fetch_pkg(pkg_name, 0)
    # Locate the extracted binary and check missing shared libraries via ldd.
    bin_path = find_extracted_bin(cmd_name)
    if not bin_path:
        raise RuntimeError(f"binary '{cmd_name}' not found inside package '{pkg_name}'")
    for _depth in range(3):
        missing = missing_libs(bin_path)
        if not missing:
            break
        added = 0
        for soname in missing:
            lib_base = soname.split(".so")[0].lower().replace("_", "-")
            candidates = [k for k in idx if k == lib_base or k.startswith(lib_base) and not k.endswith(("-dev", "-dbg", "-doc"))]
            candidates.sort(key=len)
            if candidates:
                before = len(seen)
                fetch_pkg(candidates[0], 1)
                if len(seen) > before:
                    added += 1
        if added == 0:
            break
    return bin_path

def load_apk_index():
    mirror = "https://dl-cdn.alpinelinux.org/alpine/latest-stable"
    pkgs = {}
    for repo in ("main", "community"):
        idx_file = os.path.join(cache, f"apk-{repo}.tar.gz")
        if not os.path.exists(idx_file):
            try:
                dl(f"{mirror}/{repo}/x86_64/APKINDEX.tar.gz", idx_file)
            except Exception:
                continue
        with tarfile.open(idx_file, "r:gz") as tf:
            txt = tf.extractfile("APKINDEX").read().decode("utf-8", errors="replace")
            cur = {}
            for line in txt.splitlines():
                if not line:
                    if cur.get("P") and cur.get("V"):
                        pkgs[cur["P"]] = f"{mirror}/{repo}/x86_64/{cur['P']}-{cur['V']}.apk"
                    cur = {}
                elif len(line) > 2 and line[1] == ":":
                    cur[line[0]] = line[2:]
    return pkgs

def install_apk_pkg(pkg_name):
    idx = load_apk_index()
    if pkg_name not in idx:
        raise RuntimeError(f"Alpine package '{pkg_name}' not found")
    url = idx[pkg_name]
    dest = os.path.join(cache, os.path.basename(url))
    if not os.path.exists(dest):
        print(f"OpenKVM:   fetching {url}")
        dl(url, dest)
    with tarfile.open(dest, "r:gz") as tf:
        for m in tf.getmembers():
            if m.name.startswith(".") or m.name.startswith("/") or ".." in m.name.split("/"):
                continue
            tf.extract(m, root)
    bin_path = find_extracted_bin(cmd_name)
    if not bin_path:
        raise RuntimeError(f"binary '{cmd_name}' not found inside Alpine package '{pkg_name}'")
    return bin_path

def install_rpm_pkg(pkg_name):
    el = distro_major if distro_major in ("8", "9", "10") else "9"
    if distro_id == "fedora":
        base_urls = [f"https://dl.fedoraproject.org/pub/fedora/linux/releases/{distro_major or '41'}/Everything/x86_64/os"]
    else:
        base_urls = [
            f"https://repo.almalinux.org/almalinux/{el}/BaseOS/x86_64/os",
            f"https://repo.almalinux.org/almalinux/{el}/AppStream/x86_64/os",
        ]
    target_url = None
    for b in base_urls:
        try:
            repomd_path = os.path.join(cache, re.sub(r"[^a-zA-Z0-9]+", "_", b) + ".repomd.xml")
            if not os.path.exists(repomd_path):
                dl(f"{b}/repodata/repomd.xml", repomd_path)
            tree = ET.parse(repomd_path)
            ns = {"r": "http://linux.duke.edu/metadata/repo"}
            primary_href = None
            for d in tree.findall("r:data", ns):
                if d.get("type") == "primary":
                    primary_href = d.find("r:location", ns).get("href")
                    break
            if not primary_href:
                continue
            primary_path = os.path.join(cache, os.path.basename(primary_href))
            if not os.path.exists(primary_path):
                dl(f"{b}/{primary_href}", primary_path)
            with gzip.open(primary_path, "rb") as gz:
                ptree = ET.parse(gz)
            pns = {"p": "http://linux.duke.edu/metadata/common"}
            for p in ptree.findall("p:package", pns):
                name = p.find("p:name", pns).text
                arch = p.find("p:arch", pns).text
                if name == pkg_name and arch == "x86_64":
                    loc = p.find("p:location", pns).get("href")
                    target_url = f"{b}/{loc}"
                    break
            if target_url:
                break
        except Exception:
            continue
    if not target_url:
        raise RuntimeError(f"RPM package '{pkg_name}' not found")
    dest = os.path.join(cache, os.path.basename(target_url))
    if not os.path.exists(dest):
        print(f"OpenKVM:   fetching {target_url}")
        dl(target_url, dest)
    if shutil.which("rpm2cpio") and shutil.which("cpio"):
        p1 = subprocess.Popen(["rpm2cpio", dest], stdout=subprocess.PIPE)
        subprocess.run(["cpio", "-idm", "--quiet"], cwd=root, stdin=p1.stdout, check=True)
        p1.wait()
    elif shutil.which("bsdtar"):
        subprocess.run(["bsdtar", "-xf", dest, "-C", root], check=True)
    else:
        raise RuntimeError("neither rpm2cpio+cpio nor bsdtar available to extract .rpm")
    bin_path = find_extracted_bin(cmd_name)
    if not bin_path:
        raise RuntimeError(f"binary '{cmd_name}' not found inside RPM '{pkg_name}'")
    return bin_path

def find_extracted_bin(name):
    for rel in ("usr/bin", "usr/sbin", "bin", "sbin", "usr/local/bin", "usr/local/sbin"):
        cand = os.path.join(root, rel, name)
        if os.path.isfile(cand) or os.path.islink(cand):
            return cand
    return None

def lib_dirs():
    dirs = []
    for rel in (
        "usr/lib/x86_64-linux-gnu",
        "lib/x86_64-linux-gnu",
        "usr/lib64",
        "lib64",
        "usr/lib",
        "lib",
    ):
        d = os.path.join(root, rel)
        if os.path.isdir(d):
            dirs.append(d)
    return dirs

def missing_libs(bin_path):
    if not shutil.which("ldd"):
        return []
    env = os.environ.copy()
    ld = ":".join(lib_dirs())
    if ld:
        env["LD_LIBRARY_PATH"] = ld + (":" + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")
    proc = subprocess.run(["ldd", bin_path], env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    out = []
    for line in proc.stdout.splitlines():
        if "=> not found" in line:
            out.append(line.strip().split("=>")[0].strip())
    return out

match = f" {distro_id} {distro_like} "
bin_path = None
errors = []
if " alpine " in match and pkg_apk:
    try:
        bin_path = install_apk_pkg(pkg_apk)
    except Exception as e:
        errors.append(str(e))
elif any(k in match for k in (" rhel ", " rocky ", " almalinux ", " centos ", " fedora ", " ol ", " openeuler ", " anolis ", " opencloudos ", " alinux ", " tencentos ", " amzn ", " opensuse", " sles ", " sled ", " suse ")) and pkg_rpm:
    try:
        bin_path = install_rpm_pkg(pkg_rpm)
    except Exception as e:
        errors.append(str(e))
if bin_path is None and pkg_deb:
    try:
        bin_path = install_deb_tree(pkg_deb)
    except Exception as e:
        errors.append(str(e))
if bin_path is None:
    print("OpenKVM: WARNING: binary fallback failed for " + cmd_name + ": " + "; ".join(errors), file=sys.stderr)
    sys.exit(1)

wrapper_path = f"/usr/local/bin/{cmd_name}"
ld_path = ":".join(lib_dirs())
os.makedirs(os.path.dirname(wrapper_path), exist_ok=True)
lines = ["#!/usr/bin/env bash", marker]
if ld_path:
    lines.append(f'export LD_LIBRARY_PATH="{ld_path}${{LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}}"')
lines.append(f'exec "{bin_path}" "$@"')
script = "\n".join(lines) + "\n"
with open(wrapper_path, "w", encoding="utf-8") as f:
    f.write(script)
os.chmod(wrapper_path, 0o755)
print(f"OpenKVM: installed binary fallback wrapper {wrapper_path} -> {bin_path}")
PY
}

ensure_envsubst() {
    if command -v envsubst >/dev/null 2>&1 && ! force_fallback_for envsubst; then
        return 0
    fi
    if fallback_download_binary envsubst gettext-base gettext gettext; then
        return 0
    fi
    if command -v python3 >/dev/null 2>&1; then
        cat > /usr/local/bin/envsubst <<EOF
#!/usr/bin/env python3
$wrapper_marker
import os, re, sys
allowed = None
if len(sys.argv) > 1:
    allowed = set(re.findall(r'\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?', sys.argv[1]))
data = sys.stdin.read()
def repl(m):
    key = m.group(1) or m.group(2)
    if allowed is not None and key not in allowed:
        return m.group(0)
    return os.environ.get(key, '')
sys.stdout.write(re.sub(r'\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)', repl, data))
EOF
        chmod 0755 /usr/local/bin/envsubst
        log "Created envsubst compatibility wrapper at /usr/local/bin/envsubst."
        return 0
    fi
    die "Missing envsubst and python3."
}

ensure_binary_components() {
    # Format: cmd:deb_pkg:rpm_pkg:apk_pkg:required(yes|no)
    local specs=(
        "virsh:libvirt-clients:libvirt-client:libvirt-client:yes"
        "qemu-system-x86_64:qemu-system-x86:qemu-kvm-core:qemu-system-x86_64:yes"
        "qemu-img:qemu-utils:qemu-img:qemu-img:yes"
        "virt-host-validate:libvirt-clients:libvirt-client:libvirt-client:no"
        "genisoimage:genisoimage:genisoimage:cdrkit:yes"
        "virt-customize:guestfs-tools:libguestfs-tools-c::no"
        "dnsmasq:dnsmasq-base:dnsmasq:dnsmasq:yes"
        "ssh:openssh-client:openssh-clients:openssh-client:yes"
        "nc:netcat-openbsd:nmap-ncat:netcat-openbsd:yes"
        "ip:iproute2:iproute:iproute2:yes"
        "ping:iputils-ping:iputils:iputils:yes"
        "nft:nftables:nftables:nftables:no"
        "setfacl:acl:acl:acl:no"
        "ovn-nbctl:ovn-common:ovn::no"
        "ovn-sbctl:ovn-common:ovn::no"
        "ovsdb-client:openvswitch-common:openvswitch::no"
    )
    if [[ $mode != virt-only ]]; then
        specs+=(
            "nginx:nginx:nginx:nginx:yes"
            "openssl:openssl:openssl:openssl:yes"
            "xz:xz-utils:xz:xz:yes"
        )
    fi

    local spec cmd deb rpm apk req
    for spec in "${specs[@]}"; do
        IFS=':' read -r cmd deb rpm apk req <<<"$spec"
        if command -v "$cmd" >/dev/null 2>&1 && ! force_fallback_for "$cmd"; then
            continue
        fi
        # Alias genisoimage to xorrisofs / mkisofs when available and not forced.
        if [[ $cmd == genisoimage ]] && ! force_fallback_for genisoimage; then
            local iso_alt=""
            for alt in xorrisofs mkisofs; do
                if command -v "$alt" >/dev/null 2>&1; then
                    iso_alt=$(command -v "$alt")
                    break
                fi
            done
            if [[ -n $iso_alt ]]; then
                printf '#!/usr/bin/env bash\n%s\nexec "%s" "$@"\n' "$wrapper_marker" "$iso_alt" > /usr/local/bin/genisoimage
                chmod 0755 /usr/local/bin/genisoimage
                log "Linked /usr/local/bin/genisoimage -> $iso_alt."
                continue
            fi
        fi
        if ! fallback_download_binary "$cmd" "$deb" "$rpm" "$apk"; then
            if [[ $req == yes ]]; then
                die "Required component '$cmd' could not be installed via package manager or binary fallback."
            else
                warn "Optional component '$cmd' is unavailable; related features may be limited."
            fi
        fi
    done

    if [[ $mode != virt-only ]]; then
        ensure_envsubst
    fi

    # Ensure libvirtd binary and systemd unit exist if package manager missed it.
    if ! command -v libvirtd >/dev/null 2>&1 && ! systemctl cat libvirtd.socket >/dev/null 2>&1 && ! systemctl cat virtqemud.socket >/dev/null 2>&1; then
        fallback_download_binary libvirtd libvirt-daemon-system libvirt-daemon-kvm libvirt-daemon ||
            die "Could not install libvirtd via package manager or binary fallback."
        if [[ ! -e /etc/systemd/system/libvirtd.service ]]; then
            cat > /etc/systemd/system/libvirtd.service <<'EOF'
[Unit]
Description=OpenKVM fallback libvirt daemon
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/libvirtd
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
            systemctl daemon-reload
            systemctl enable --now libvirtd.service
        fi
    fi
}

# ---------------------------------------------------------------------------
# libvirt configuration & verification
# ---------------------------------------------------------------------------

detect_qemu_user() {
    if id -u libvirt-qemu >/dev/null 2>&1; then
        qemu_user=libvirt-qemu
    elif id -u qemu >/dev/null 2>&1; then
        qemu_user=qemu
    elif id -u libvirt-kvm >/dev/null 2>&1; then
        qemu_user=libvirt-kvm
    else
        qemu_user=""
    fi
}

ensure_kvm_permissions() {
    if command -v udevadm >/dev/null 2>&1; then
        udevadm trigger --action=change "$KVM_DEV_PATH" 2>/dev/null || true
        udevadm settle --timeout=5 2>/dev/null || true
    fi
    detect_qemu_user
    [[ -n $qemu_user ]] || return 0

    # Open /dev/kvm directly instead of calling external /usr/bin/test:
    # uutils-coreutils test on Ubuntu 26.04 does not evaluate supplementary
    # groups or POSIX ACLs when checking -r/-w.
    if ! runuser -u "$qemu_user" -- sh -c 'exec 8<> "$1"' _ "$KVM_DEV_PATH" 2>/dev/null; then
        if getent group kvm >/dev/null 2>&1; then
            usermod -aG kvm "$qemu_user" 2>/dev/null || true
            chgrp kvm "$KVM_DEV_PATH" 2>/dev/null || true
            chmod 0660 "$KVM_DEV_PATH" 2>/dev/null || true
        fi
    fi
    runuser -u "$qemu_user" -- sh -c 'exec 8<> "$1"' _ "$KVM_DEV_PATH" 2>/dev/null ||
        die "QEMU user ($qemu_user) lacks read/write access to $KVM_DEV_PATH."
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
        if [[ ! -f $conf_file ]]; then
            warn "Missing libvirt daemon config $conf_file; skipping persistent host_uuid write."
            return 0
        fi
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
    elif systemctl cat libvirtd.socket >/dev/null 2>&1; then
        systemctl enable --now libvirtd.socket
    elif systemctl cat libvirtd.service >/dev/null 2>&1; then
        systemctl enable --now libvirtd.service
    fi

    ensure_persistent_host_uuid
}

verify_libvirt_runtime() {
    local tool
    for tool in virsh qemu-img genisoimage qemu-system-x86_64; do
        command -v "$tool" >/dev/null 2>&1 || die "Required virtualization tool missing from PATH: $tool"
    done
    if command -v virt-host-validate >/dev/null 2>&1; then
        local validate_out
        if ! validate_out=$(virt-host-validate qemu 2>&1); then
            echo "$validate_out" >&2
            die "virt-host-validate qemu failed. Resolve the FAIL item(s) above."
        fi
    else
        warn "virt-host-validate not installed; continuing with direct libvirt checks."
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
    virsh -c qemu:///system nwfilter-dumpxml clean-traffic >/dev/null || warn "libvirt clean-traffic nwfilter missing; ensure nwfilter definitions are loaded."
    log "libvirt/KVM runtime verified (host UUID: $host_uuid)."
}

ensure_libguestfs_kernel() {
    if compgen -G '/boot/vmlinuz-*' >/dev/null; then
        return 0
    fi
    case "$PKG_MGR" in
        apt)
            local kernel=linux-image-amd64
            if [[ $DISTRO_ID == ubuntu ]]; then kernel=linux-image-virtual; fi
            apt-get install -y --no-install-recommends "$kernel" ||
                warn "Could not install kernel package '$kernel' for libguestfs; snapshot cloning requires a bootable kernel."
            ;;
        dnf|yum)
            "$PKG_MGR" install -y kernel-core || warn "Could not install kernel-core for libguestfs."
            ;;
        zypper)
            zypper --non-interactive install --no-recommends kernel-default || warn "Could not install kernel-default for libguestfs."
            ;;
        *)
            warn "No distro kernel found in /boot/vmlinuz-*; libguestfs snapshot cloning may fail until a kernel is present."
            ;;
    esac
}

# ---------------------------------------------------------------------------
# PostgreSQL 18 / bbolt database setup
# ---------------------------------------------------------------------------

setup_database() {
    local requested=${OPENKVM_DB_BACKEND:-auto}
    local pg_bin=""
    local pg_mode=""

    if [[ $requested != bbolt ]]; then
        if [[ -x /usr/lib/postgresql/18/bin/psql ]]; then
            pg_bin=/usr/lib/postgresql/18/bin
            pg_mode=debian18
        elif [[ -x /usr/pgsql-18/bin/psql ]]; then
            pg_bin=/usr/pgsql-18/bin
            pg_mode=rhel18
        elif command -v psql >/dev/null 2>&1; then
            pg_bin=$(dirname "$(command -v psql)")
            pg_mode=generic
        fi
    fi

    if [[ -z $pg_bin || $requested == bbolt ]]; then
        if [[ $requested == postgres ]]; then
            die "PostgreSQL requested via OPENKVM_DB_BACKEND=postgres, but psql is unavailable."
        fi
        DB_BACKEND=bbolt
        warn "PostgreSQL 18 is unavailable; configuring OpenKVM to use embedded bbolt ($data/openkvm.db)."
        if [[ ! -f $conf/install.env ]]; then
            install -d -m 0700 "$conf"
            cat > "$work/install.env" <<EOF
OPENKVM_DATABASE_URL=
OPENKVM_DATA_DIR=$data
OPENKVM_LISTEN=127.0.0.1:$api
OPENKVM_API_PORT=$api
OPENKVM_WEB_PORT=$web
EOF
            install -m 0600 "$work/install.env" "$conf/install.env.new"
            mv -T "$conf/install.env.new" "$conf/install.env"
        fi
        return 0
    fi

    DB_BACKEND=postgres
    local pgport=5432
    if [[ $pg_mode == debian18 ]]; then
        if [[ ! -f /etc/postgresql/18/main/postgresql.conf ]]; then
            pg_createcluster 18 main
        fi
        systemctl enable --now postgresql@18-main.service
        pgport=$(pg_lsclusters -h 18 main | awk '{print $3}')
    elif [[ $pg_mode == rhel18 ]]; then
        if [[ ! -f /var/lib/pgsql/18/data/PG_VERSION ]]; then
            /usr/pgsql-18/bin/postgresql-18-setup initdb
        fi
        systemctl enable --now postgresql-18.service
    else
        systemctl enable --now postgresql.service || warn "Could not enable postgresql.service; ensure PostgreSQL is running."
    fi

    pgadmin() { runuser -u postgres -- "$pg_bin/psql" -XAtq -v ON_ERROR_STOP=1 -h /var/run/postgresql -p "$pgport" -d postgres "$@"; }
    local role owner
    role=$(pgadmin -c "SELECT rolname FROM pg_roles WHERE rolname='openkvm_native'")
    owner=$(pgadmin -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='openkvm_native'")
    if [[ ! -f $conf/install.env ]]; then
        [[ -z $role && -z $owner ]] || die "PostgreSQL already has an unmanaged openkvm_native role or database."
        install -d -m 0700 "$conf"
        local password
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
    # shellcheck source=/dev/null
    . "$conf/install.env"
    set +a
    if [[ -z ${OPENKVM_DATABASE_URL:-} ]]; then
        DB_BACKEND=bbolt
        log "Existing installation uses embedded bbolt storage."
        return 0
    fi
    if [[ -z $role ]]; then
        pgadmin <<'SQL'
\getenv pw PGPASSWORD
CREATE ROLE openkvm_native LOGIN PASSWORD :'pw';
SQL
    fi
    appsql() { "$pg_bin/psql" -XAtq -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$pgport" -U openkvm_native "$@"; }
    appsql -d postgres -c 'SELECT 1' >/dev/null
    if [[ -z $owner ]]; then
        pgadmin -c 'CREATE DATABASE openkvm_native OWNER openkvm_native'
    elif [[ $owner != openkvm_native ]]; then
        die "Unexpected database owner: $owner"
    fi
    appsql -d openkvm_native -f "$repo/service/init.sql" >/dev/null
    unset PGPASSWORD
}

# ---------------------------------------------------------------------------
# Read-only --check mode
# ---------------------------------------------------------------------------

run_check_mode() {
    local failures=0
    pass_msg() { echo "[PASS] $*"; }
    info_msg() { echo "[INFO] $*"; }
    warn_msg() { echo "[WARN] $*"; }
    fail_msg() { echo "[FAIL] $*"; failures=$((failures + 1)); }

    check_platform
    pass_msg "Platform: Linux x86_64 (${DISTRO_NAME}, id=${DISTRO_ID}, version=${DISTRO_VERSION}, pkg_mgr=${PKG_MGR})"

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

    if [[ -c $KVM_DEV_PATH ]]; then
        if [[ $EUID == 0 ]]; then
            if ( exec 8<>"$KVM_DEV_PATH" ) 2>/dev/null; then
                pass_msg "$KVM_DEV_PATH exists and is usable"
            else
                fail_msg "$(explain_kvm_module_failure)"
            fi
        elif [[ -r $KVM_DEV_PATH && -w $KVM_DEV_PATH ]]; then
            pass_msg "$KVM_DEV_PATH exists and is accessible by current user"
        else
            info_msg "$KVM_DEV_PATH exists ($(stat -c '%A %U:%G' "$KVM_DEV_PATH")); run with sudo to test opening $KVM_DEV_PATH"
        fi
    elif $has_vmx || $has_svm; then
        warn_msg "$KVM_DEV_PATH is not present yet; install-systemd.sh will attempt 'modprobe kvm' and 'modprobe ${kvm_mod:-kvm}'"
    else
        fail_msg "$KVM_DEV_PATH is missing"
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
                    warn_msg "libvirt nwfilter clean-traffic is missing"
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

# ---------------------------------------------------------------------------
# Main execution
# ---------------------------------------------------------------------------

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

install_packages_via_mgr
ensure_binary_components
ensure_libguestfs_kernel
configure_libvirt_runtime
verify_libvirt_runtime

if [[ $mode == virt-only ]]; then
    log "Virtualization and libvirt runtime environment is ready."
    exit 0
fi

if [[ ! -f $conf/install.env ]]; then
    if command -v ss >/dev/null 2>&1; then
        for port in "$api" "$web"; do
            listeners=$(ss -H -ltn "sport = :$port")
            [[ -z $listeners ]] || die "Port $port is occupied. Set OPENKVM_API_PORT and OPENKVM_WEB_PORT."
        done
    fi
fi

probe_url() {
    local url=$1
    if command -v curl >/dev/null 2>&1; then
        curl -IsS --connect-timeout 4 --max-time 6 "$url" >/dev/null 2>&1
    elif command -v wget >/dev/null 2>&1; then
        wget -q --spider -T 5 -t 1 "$url" >/dev/null 2>&1
    else
        return 0
    fi
}

# Keep pinned build tools private. Verify each archive before extraction.
install -d -m 0700 "$tools"
toolchain() {
    local digest=$1
    shift
    local first_url=$1 archive="$tools/${1##*/}"
    if [[ ! -f $archive ]] || ! echo "$digest  $archive" | sha256sum --check --status; then
        local downloaded=false candidate
        for candidate in "$@"; do
            rm -f -- "$work/download"
            if fetch_url "$candidate" "$work/download" && echo "$digest  $work/download" | sha256sum --check --status; then
                install -m 0600 "$work/download" "$archive"
                downloaded=true
                break
            fi
            warn "Toolchain download or checksum failed from $candidate; trying fallback mirror if available..."
        done
        $downloaded || die "Failed to download and verify toolchain: $first_url"
    fi
    tar -xf "$archive" -C "$work"
}
toolchain 7226736c2339719cda28fbf3a54d71aa63bcefe376e98cef00034268dab24840 \
    https://dl.google.com/go/go1.27.4.linux-amd64.tar.gz \
    https://golang.google.cn/dl/go1.27.4.linux-amd64.tar.gz
toolchain 6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6 \
    https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz \
    https://npmmirror.com/mirrors/node/v24.22.1/node-v24.22.1-linux-x64.tar.xz
export PATH="$work/go/bin:$work/node-v24.22.1-linux-x64/bin:$PATH"
export GOMODCACHE="$tools/gomodcache" GOCACHE="$work/gocache"
if [[ -z ${GOPROXY:-} ]] && ! probe_url https://proxy.golang.org; then
    log "proxy.golang.org is unreachable; falling back to GOPROXY=https://goproxy.cn,direct (verified against service/go.sum)."
    export GOPROXY="https://goproxy.cn,direct"
fi
if [[ -z ${GOSUMDB:-} ]] && ! probe_url https://sum.golang.org; then
    export GOSUMDB="sum.golang.google.cn"
fi
if [[ -z ${npm_config_registry:-} ]] && ! probe_url https://registry.npmjs.org; then
    log "registry.npmjs.org is unreachable; falling back to https://registry.npmmirror.com (verified against web/package-lock.json)."
    export npm_config_registry="https://registry.npmmirror.com"
fi
mkdir -p "$work/build/bin" "$work/web"
CGO_ENABLED=0 go -C "$repo/service" build -mod=readonly -trimpath -o "$work/build/bin/" ./cmd/openkvm ./cmd/openkvm-migrate
tar -C "$repo/web" --exclude='./node_modules' --exclude='./dist' -cf - . | tar -C "$work/web" -xf -
(cd "$work/web" && npm ci --cache "$tools/npm-cache" --no-fund --no-audit && npm run build)
mv "$work/web/dist" "$work/build/web"

setup_database

install -d -m 0711 "$data" "$data/objects"
if [[ -n $qemu_user ]]; then
    runuser -u "$qemu_user" -- sh -c 'cd -- "$1"' _ "$data/objects" 2>/dev/null ||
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
set -a
# shellcheck source=/dev/null
. "$conf/install.env"
set +a
export OPENKVM_WEB_BIND_ADDRESS=127.0.0.1 OPENKVM_WEB_SSL='' OPENKVM_WEB_TLS_DIRECTIVES=''
# Only expand deployment settings. Leave Nginx variables such as $uri intact.
# shellcheck disable=SC2016
fields='${OPENKVM_WEB_BIND_ADDRESS}${OPENKVM_WEB_PORT}${OPENKVM_WEB_SSL}${OPENKVM_WEB_TLS_DIRECTIVES}${OPENKVM_API_PORT}'
sed "s|root /usr/share/nginx/html;|root $base/current/web;|" "$repo/deploy/nginx.conf.template" |
    envsubst "$fields" > "$work/site"
# Recognize previous stock templates (both pre-Cache-Control and pre-WebSocket)
# without overwriting operator customizations.
awk '
    /^    location \/assets\/ \{/ { skip=1; next }
    skip && /^    \}/ { skip=0; next }
    skip { next }
    /add_header Cache-Control "no-cache";/ { next }
    { print }
' "$work/site" | awk 'NF || !blank++ { if (NF) blank=0; print }' > "$work/pre-cache-site"
sed '/^map /,/^}/d; /proxy_set_header Upgrade /d; /proxy_set_header Connection /d' "$work/pre-cache-site" > "$work/previous-site"
if [[ ! -e $site ]]; then
    check_default_site=yes
    install -m 0644 "$work/site" "$site"
elif cmp -s "$site" "$work/pre-cache-site" || cmp -s "$site" "$work/previous-site"; then
    cp -a "$site" "$work/prior-site"
    install -m 0644 "$work/site" "$site"
    if ! nginx -t; then
        install -m 0644 "$work/prior-site" "$site"
        die "Could not upgrade stock Nginx site. Previous site restored."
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
# Prune older build-* directories while keeping the active release and recent rollbacks.
active_release=$(readlink -f "$base/current" || true)
if [[ -d $base/releases && -n $active_release ]]; then
    mapfile -t old_releases < <(ls -1dt "$base/releases"/build-* 2>/dev/null | tail -n +4 || true)
    for old_rel in "${old_releases[@]}"; do
        if [[ -d $old_rel && $(readlink -f "$old_rel") != "$active_release" ]]; then
            rm -rf --one-file-system -- "$old_rel"
        fi
    done
fi
if [[ $check_default_site == yes ]]; then
    url="http://127.0.0.1:$OPENKVM_WEB_PORT"
    "${probe[@]}" "$url/healthz" >/dev/null
    "${probe[@]}" "$url/" -o "$work/index.html"
    cmp "$base/current/web/index.html" "$work/index.html" || die "Nginx did not serve the built frontend."
    echo "OpenKVM ready ($DB_BACKEND): $url"
else
    echo "OpenKVM ready ($DB_BACKEND). Web listener configuration: $site"
fi
