#!/usr/bin/env bash
# Remove the deployment created by install-systemd.sh.
set -Eeuo pipefail
die() { echo "OpenKVM: $*" >&2; exit 1; }
usage() {
    echo "Usage: sudo bash deploy/uninstall-systemd.sh [--purge]"
    echo "Default: remove the API service, Web site and releases; retain configuration and data."
    echo "--purge: also drop the native database and role, remove native configuration, build archives and installer-managed binary wrappers."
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
wrapper_marker='# managed-by: openkvm-installer'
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

db_url=$(sed -n 's/^OPENKVM_DATABASE_URL=//p' "$conf/install.env")
uses_pg=false
[[ -n $db_url ]] && uses_pg=true

psql_bin=""
pgport=5432
if $uses_pg; then
    if [[ -x /usr/lib/postgresql/18/bin/psql ]]; then
        psql_bin=/usr/lib/postgresql/18/bin/psql
        pgport=$(pg_lsclusters -h 18 main | awk '{print $3}')
    elif [[ -x /usr/pgsql-18/bin/psql ]]; then
        psql_bin=/usr/pgsql-18/bin/psql
    elif command -v psql >/dev/null 2>&1; then
        psql_bin=$(command -v psql)
    fi
fi

pgadmin() {
    runuser -u postgres -- "$psql_bin" -XAtq -v ON_ERROR_STOP=1 \
        -h /var/run/postgresql -p "$pgport" "$@"
}
check_resources() {
    if $uses_pg && [[ -n ${owner:-} ]]; then
        local count
        count=$(pgadmin -d openkvm_native -c 'SELECT count(*) FROM openkvm.resources')
        [[ $count == 0 ]] || die "The database contains $count managed resources. Remove them via OpenKVM before --purge."
    fi
}
check_bbolt_resources() {
    if ! $uses_pg && [[ -f $data/openkvm.db ]]; then
        if [[ -x $base/current/bin/openkvm-migrate ]]; then
            local count
            count=$("$base/current/bin/openkvm-migrate" -count-resources -source "$data/openkvm.db")
            [[ $count == 0 ]] || return 1
        fi
    fi
    return 0
}
owner=""
role=""
if $purge; then
    for path in "$data" "$data/objects" "$cache"; do
        [[ $(realpath -m -- "$path") == "$path" ]] || die "Unexpected symlink: $path"
    done
    check_mounts "$data"
    check_mounts "$conf"
    check_mounts "$cache"
    if $uses_pg; then
        [[ -n $psql_bin ]] || die "Cannot locate psql for database cleanup."
        [[ $pgport =~ ^[0-9]+$ ]] || die "Cannot identify PostgreSQL cluster port."
        grep -Fqx "OPENKVM_DATABASE_URL=postgresql://openkvm_native@127.0.0.1:$pgport/openkvm_native?sslmode=disable" "$conf/install.env" ||
            die "The recorded database differs from the native openkvm_native database."
        owner=$(pgadmin -d postgres -c "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname='openkvm_native'")
        [[ -z $owner || $owner == openkvm_native ]] || die "Unexpected database owner: $owner"
        role=$(pgadmin -d postgres -c "SELECT rolname FROM pg_roles WHERE rolname='openkvm_native'")
        if [[ -n $role ]]; then
            password=$(sed -n 's/^PGPASSWORD=//p' "$conf/install.env")
            [[ -n $password ]] || die "Missing native database credential."
            PGPASSWORD=$password "$psql_bin" -XAtqw -h 127.0.0.1 -p "$pgport" -U openkvm_native -d postgres -c 'SELECT 1' >/dev/null
            unset password
        fi
        check_resources
    fi
    if [[ -d $data ]]; then
        if $uses_pg; then
            other=$(find "$data" -xdev ! -type d -print -quit)
        else
            other=$(find "$data" -xdev ! -type d ! -path "$data/openkvm.db" ! -path "$data/openkvm.db.lock" -print -quit)
        fi
        [[ -z $other ]] || die "Storage contains files. Verify and back up remaining disks in $data before --purge."
    fi
fi

if [[ -e $unit ]]; then
    systemctl stop openkvm-api.service || true
fi
if $purge && ! check_bbolt_resources; then
    if [[ -e $unit ]]; then
        systemctl start openkvm-api.service || true
    fi
    die "The bbolt database still contains managed resources. Remove them via OpenKVM before --purge."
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
if ! $uses_pg; then
    rm -f -- "$data/openkvm.db" "$data/openkvm.db.lock"
fi
if [[ -d $data ]]; then
    find "$data" -xdev -depth -type d -empty -delete
    [[ ! -e $data ]] || die "Storage is no longer empty. Inspect $data before retrying."
fi
if $uses_pg; then
    pgadmin -d postgres -c 'DROP DATABASE IF EXISTS openkvm_native'
    pgadmin -d postgres -c 'DROP ROLE IF EXISTS openkvm_native'
fi
for wrapper in /usr/local/bin/*; do
    if [[ -f $wrapper && ! -L $wrapper ]] && grep -Fqx "$wrapper_marker" "$wrapper" 2>/dev/null; then
        rm -f -- "$wrapper"
    fi
done
if [[ -d $cache/gomodcache ]]; then
    chmod -R u+w -- "$cache/gomodcache" 2>/dev/null || true
fi
rm -rf --one-file-system -- "$cache/pkgs" "$cache/gomodcache" "$cache/npm-cache"
rm -f -- "$cache/go1.27.4.linux-amd64.tar.gz" "$cache/node-v24.22.1-linux-x64.tar.xz"
if [[ -d $cache ]]; then rmdir --ignore-fail-on-non-empty -- "$cache"; fi
rm -f -- "$saved" "$conf/openkvm.json" "$conf/install.env"
rmdir --ignore-fail-on-non-empty -- "$conf"
echo "Native OpenKVM purged."
