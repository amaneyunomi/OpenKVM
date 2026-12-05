#!/usr/bin/env bash
# Install the native, single-host OpenKVM stack from this checkout.
set -Eeuo pipefail
die() { echo "OpenKVM: $*" >&2; exit 1; }
[[ $EUID == 0 ]] || die "Run with sudo."
[[ $(uname -m) == x86_64 && -d /run/systemd/system ]] || die "Requires Linux amd64 with systemd."
[[ -c /dev/kvm ]] || die "Enable hardware virtualization (/dev/kvm is required)."
. /etc/os-release
case "$ID:$VERSION_ID" in
    ubuntu:24.04|ubuntu:26.04|debian:12|debian:13) ;;
    *) die "Supported on Ubuntu 24.04/26.04 and Debian 12/13." ;;
esac

repo=$(cd "$(dirname "$0")/.." && pwd)
cd /
base=/opt/openkvm-native
conf=/etc/openkvm-native
data=/var/lib/openkvm-native
site=/etc/nginx/conf.d/openkvm-native.conf
unit=/etc/systemd/system/openkvm-api.service
exec 9>/run/lock/openkvm-native-install.lock
flock -n 9 || die "Another OpenKVM installation is running."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
if [[ ! -f $conf/install.env ]]; then
    for path in "$base" "$site" "$unit" "$data" "$conf/openkvm.json"; do
        [[ ! -e $path && ! -L $path ]] || die "Existing unmanaged path: $path"
    done
    api=${OPENKVM_API_PORT:-8080}
    web=${OPENKVM_WEB_PORT:-8088}
    for port in "$api" "$web"; do
        [[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] || die "Invalid port: $port"
    done
    [[ $api != "$web" ]] || die "API and Web ports must differ."
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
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
apt-get install -y --no-install-recommends postgresql-18 nginx libvirt-daemon-system libvirt-clients \
    qemu-system-x86 qemu-utils dnsmasq-base genisoimage guestfs-tools openssh-client \
    netcat-openbsd nftables iproute2 iputils-ping openvswitch-common ovn-common \
    openssl gettext-base xz-utils
if [[ ! -f $conf/install.env ]]; then
    for port in "$api" "$web"; do
        listeners=$(ss -H -ltn "sport = :$port")
        [[ -z $listeners ]] || die "Port $port is occupied. Set OPENKVM_API_PORT and OPENKVM_WEB_PORT."
    done
fi
# libguestfs builds its appliance from a distro kernel, including on WSL.
if ! compgen -G '/boot/vmlinuz-*' >/dev/null; then
    kernel=linux-image-amd64
    if [[ $ID == ubuntu ]]; then kernel=linux-image-virtual; fi
    apt-get install -y --no-install-recommends "$kernel"
fi
if systemctl cat virtqemud.socket >/dev/null 2>&1 && ! systemctl is-active --quiet libvirtd.socket && ! systemctl is-enabled --quiet libvirtd.socket; then
    systemctl enable --now virtqemud.socket virtnetworkd.socket virtnwfilterd.socket
else
    systemctl enable --now libvirtd.socket
fi
virsh -c qemu:///system nodeinfo >/dev/null
virsh -c qemu:///system domcapabilities --virttype kvm >/dev/null
virsh -c qemu:///system nwfilter-dumpxml clean-traffic >/dev/null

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
