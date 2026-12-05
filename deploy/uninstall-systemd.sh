#!/usr/bin/env bash
# Remove the deployment created by install-systemd.sh.
set -Eeuo pipefail
die() { echo "OpenKVM: $*" >&2; exit 1; }
usage() {
    echo "Usage: sudo bash deploy/uninstall-systemd.sh [--purge]"
    echo "Default: remove the API service, Web site and releases; retain configuration and data."
    echo "--purge: also drop the native database and role, and remove native configuration and build archives."
    echo "         First remove managed resources via OpenKVM and back up the database and disks."
}
purge=false
case "${1:-}" in
    --help|-h) usage; exit 0 ;;
    --purge) purge=true ;;
    '') ;;
    *) usage >&2; exit 2 ;;
esac
(( $# <= 1 )) || { usage >&2; exit 2; }
[[ $EUID == 0 && -d /run/systemd/system ]] || die "Run as root on the systemd host."
cd /
base=/opt/openkvm-native
conf=/etc/openkvm-native
data=/var/lib/openkvm-native
cache=/var/cache/openkvm-installer
site=/etc/nginx/conf.d/openkvm-native.conf
saved=$conf/nginx-site.saved
unit=/etc/systemd/system/openkvm-api.service
exec 9>/run/lock/openkvm-native-install.lock
flock -n 9 || die "Another OpenKVM installation or removal is running."

for path in "$base" "$conf" "$site" "$unit"; do
    [[ $(realpath -m -- "$path") == "$path" ]] || die "Unexpected symlink: $path"
done
if [[ ! -e $conf/install.env && ! -L $conf/install.env ]]; then
    for path in "$unit" "$base" "$site" "$data"; do
        [[ ! -e $path && ! -L $path ]] || die "No install.env for existing path $path. Verify its ownership manually."
    done
    echo "No native OpenKVM installation found."
    exit 0
fi
[[ -f $conf/install.env && ! -L $conf/install.env && $(stat -c '%u:%a' "$conf/install.env") == 0:600 ]] ||
    die "Expected the root-owned 0600 installer file $conf/install.env."
if [[ -e $unit ]]; then
    grep -Fqx "ExecStart=$base/current/bin/openkvm -c $conf/openkvm.json" "$unit" ||
        die "The systemd unit belongs to a different installation."
fi
# A bind mount may share the same device as its parent; --one-file-system alone would traverse it.
check_mounts() {
    if awk -v p="$1" '$5 == p || index($5, p "/") == 1 { found=1 } END { exit !found }' /proc/self/mountinfo; then
        die "Unmount storage at or below $1 before removing it."
    fi
}
check_mounts "$base"

pgadmin() {
    runuser -u postgres -- /usr/lib/postgresql/18/bin/psql -XAtq -v ON_ERROR_STOP=1 \
        -h /var/run/postgresql -p "$pgport" "$@"
}
check_resources() {
    if [[ -n $owner ]]; then
        local count
        count=$(pgadmin -d openkvm_native -c 'SELECT count(*) FROM openkvm.resources')
        [[ $count == 0 ]] || die "The database contains $count managed resources. Remove them via OpenKVM before --purge."
    fi
}
if $purge; then
    for path in "$data" "$data/objects" "$cache"; do
        [[ $(realpath -m -- "$path") == "$path" ]] || die "Unexpected symlink: $path"
    done
    check_mounts "$data"
    check_mounts "$conf"
    check_mounts "$cache"
    pgport=$(pg_lsclusters -h 18 main | awk '{print $3}')
    [[ $pgport =~ ^[0-9]+$ ]] || die "Cannot identify the local PostgreSQL 18/main cluster."
    grep -Fqx "OPENKVM_DATABASE_URL=postgresql://openkvm_native@127.0.0.1:$pgport/openkvm_native?sslmode=disable" "$conf/install.env" ||
        die "The recorded database differs from the native 18/main database."
    owner=$(pgadmin -d postgres -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='openkvm_native'")
    [[ -z $owner || $owner == openkvm_native ]] || die "Unexpected database owner: $owner"
    role=$(pgadmin -d postgres -c "SELECT rolname FROM pg_roles WHERE rolname='openkvm_native'")
    if [[ -n $role ]]; then
        password=$(sed -n 's/^PGPASSWORD=//p' "$conf/install.env")
        [[ -n $password ]] || die "Missing native database credential."
        PGPASSWORD=$password /usr/lib/postgresql/18/bin/psql -XAtqw -h 127.0.0.1 -p "$pgport" -U openkvm_native -d postgres -c 'SELECT 1' >/dev/null
        unset password
    fi
    check_resources
    if [[ -d $data ]]; then
        other=$(find "$data" -xdev ! -type d -print -quit)
        [[ -z $other ]] || die "Storage contains files. Verify and back up remaining disks in $data before --purge."
    fi
fi

if [[ -e $site ]]; then
    [[ ! -e $saved && ! -L $saved ]] || die "Both active and saved Nginx sites exist. Resolve $saved first."
    mv -T "$site" "$saved"
    if ! nginx -t || { systemctl is-active --quiet nginx.service && ! systemctl reload nginx.service; }; then
        mv -T "$saved" "$site"
        die "Nginx validation or reload failed. The original site file has been restored."
    fi
fi
if [[ -e $unit ]]; then
    systemctl disable --now openkvm-api.service
    rm -- "$unit"
fi
systemctl daemon-reload
rm -rf --one-file-system -- "$base"
if ! $purge; then
    echo "OpenKVM uninstalled. Configuration, database and disks retained. Run install-systemd.sh to restore the service."
    exit 0
fi

# Recheck after the control plane and its workers have stopped.
check_resources
if [[ -d $data ]]; then
    find "$data" -xdev -depth -type d -empty -delete
    [[ ! -e $data ]] || die "Storage is no longer empty. Inspect $data before retrying."
fi
pgadmin -d postgres -c 'DROP DATABASE IF EXISTS openkvm_native'
pgadmin -d postgres -c 'DROP ROLE IF EXISTS openkvm_native'
rm -f -- "$cache/go1.27.4.linux-amd64.tar.gz" "$cache/node-v24.22.1-linux-x64.tar.xz"
if [[ -d $cache ]]; then rmdir --ignore-fail-on-non-empty -- "$cache"; fi
rm -f -- "$saved" "$conf/openkvm.json" "$conf/install.env"
rmdir --ignore-fail-on-non-empty -- "$conf"
echo "Native OpenKVM purged."
