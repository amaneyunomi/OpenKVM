-- OpenKVM 元数据初始化，适用于已创建的 PostgreSQL 18 数据库。
-- 在 service/ 目录执行：psql -X -v ON_ERROR_STOP=1 -d openkvm -f init.sql
-- 配置 OPENKVM_DATABASE_URL 后，Go 控制端将元数据写入这些表。
-- 默认初始化 local 节点和 default 项目。账号可由部署时提供的凭据初始化，见文件末尾。

BEGIN;
-- 同一数据库中并发运行本脚本时，串行创建 schema、表及首次启动数据。
SELECT pg_catalog.pg_advisory_xact_lock(1869636971, 1);
CREATE SCHEMA IF NOT EXISTS openkvm;
SET LOCAL search_path = pg_catalog, openkvm;

CREATE TABLE IF NOT EXISTS openkvm.schema_versions (
    version integer PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS openkvm.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL UNIQUE,
    admin boolean NOT NULL DEFAULT false,
    disabled boolean NOT NULL DEFAULT false,
    password_salt text NOT NULL CHECK (password_salt ~ '^[0-9a-f]{64}$'),
    password_hash text NOT NULL CHECK (password_hash ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS openkvm.sessions (
    token_digest text PRIMARY KEY CHECK (token_digest ~ '^[0-9a-f]{64}$'),
    user_id uuid NOT NULL REFERENCES openkvm.users ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON openkvm.sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON openkvm.sessions (expires_at);

-- 配额默认值与 internal/domain/project.go 的 NewProject 一致。用量由资源记录计算。
CREATE TABLE IF NOT EXISTS openkvm.projects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL UNIQUE,
    servers integer NOT NULL DEFAULT 20 CHECK (servers >= 0),
    vcpus integer NOT NULL DEFAULT 64 CHECK (vcpus >= 0),
    memory_mib bigint NOT NULL DEFAULT 131072 CHECK (memory_mib >= 0),
    disk_gib bigint NOT NULL DEFAULT 1024 CHECK (disk_gib >= 0),
    networks integer NOT NULL DEFAULT 16 CHECK (networks >= 0),
    images integer NOT NULL DEFAULT 32 CHECK (images >= 0),
    volumes integer NOT NULL DEFAULT 64 CHECK (volumes >= 0),
    floating_ips integer NOT NULL DEFAULT 16 CHECK (floating_ips >= 0)
);

CREATE TABLE IF NOT EXISTS openkvm.project_members (
    project_id uuid NOT NULL REFERENCES openkvm.projects ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES openkvm.users ON DELETE CASCADE,
    PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS project_members_user_idx ON openkvm.project_members (user_id);

-- 内置节点的 ID 为字符串 local；远端节点的 ID 为 UUID 字符串。
CREATE TABLE IF NOT EXISTS openkvm.nodes (
    id text PRIMARY KEY,
    name text NOT NULL UNIQUE,
    uri text NOT NULL UNIQUE,
    host_uuid uuid,
    enabled boolean NOT NULL DEFAULT true
);

-- spec 保留各资源的 API 字段，包括规则、关联的安全组和卷。
-- port 和 migration 对应 Go 模型，含 MAC、固定 IP、迁移阶段及恢复标志。
CREATE TABLE IF NOT EXISTS openkvm.resources (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id uuid NOT NULL REFERENCES openkvm.projects,
    kind text NOT NULL CHECK (kind IN ('servers', 'images', 'volumes', 'networks', 'security-groups', 'floating-ips')),
    name text NOT NULL,
    spec jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(spec) = 'object'),
    status text NOT NULL CHECK (status IN ('pending', 'ready', 'error', 'awaiting_upload', 'uploading')),
    operation text,
    error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    node_id text REFERENCES openkvm.nodes,
    network_nodes text[], -- NULL 表示旧记录沿用归属；空数组表示没有网络副本。
    port jsonb CHECK (jsonb_typeof(port) = 'object'),
    migration jsonb CHECK (jsonb_typeof(migration) = 'object'),
    pending_security_group_ids uuid[],
    source_server_id uuid,
    change_volume_id uuid,
    cidr cidr,
    sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    -- 网络的 uplink_ipv4 与浮动 IP 的 address 共用同一外部 IPv4 分配空间。
    public_ipv4 inet UNIQUE CHECK (family(public_ipv4) = 4 AND masklen(public_ipv4) = 32),
    bound_server_id uuid,
    bound_network_id uuid,
    UNIQUE (project_id, id),
    FOREIGN KEY (project_id, bound_server_id) REFERENCES openkvm.resources (project_id, id),
    FOREIGN KEY (project_id, bound_network_id) REFERENCES openkvm.resources (project_id, id),
    CHECK (public_ipv4 IS NULL OR kind IN ('networks', 'floating-ips')),
    CHECK (kind <> 'floating-ips' OR public_ipv4 IS NOT NULL),
    CHECK (bound_server_id IS NULL OR kind = 'floating-ips'),
    CHECK ((bound_server_id IS NULL) = (bound_network_id IS NULL))
);
CREATE INDEX IF NOT EXISTS resources_project_kind_idx ON openkvm.resources (project_id, kind);
CREATE INDEX IF NOT EXISTS resources_pending_idx ON openkvm.resources (created_at, id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS floating_ip_per_server_idx ON openkvm.resources (bound_server_id)
    WHERE bound_server_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS openkvm.floating_pool (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    prefix cidr NOT NULL CHECK (family(prefix) = 4),
    gateway inet NOT NULL CHECK (family(gateway) = 4),
    physnet text NOT NULL,
    chassis text[] NOT NULL CHECK (cardinality(chassis) > 0),
    router_uplink_reserve bigint NOT NULL DEFAULT 1 CHECK (router_uplink_reserve >= 1)
);

-- 探测身份与 store.probeKey 对齐；watch 和 owner 中的会话用于识别观测中断。
CREATE TABLE IF NOT EXISTS openkvm.gateway_probes (
    physnet text NOT NULL,
    upstream text NOT NULL,
    chassis text NOT NULL,
    interface_name text NOT NULL DEFAULT '',
    sample jsonb NOT NULL CHECK (jsonb_typeof(sample) = 'object'),
    PRIMARY KEY (physnet, upstream, chassis, interface_name)
);
CREATE TABLE IF NOT EXISTS openkvm.gateway_watches (
    physnet text PRIMARY KEY,
    observer_session text NOT NULL
);
CREATE TABLE IF NOT EXISTS openkvm.gateway_owners (
    network_id uuid PRIMARY KEY,
    record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object')
);
CREATE TABLE IF NOT EXISTS openkvm.gateway_events (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    observed_at timestamptz NOT NULL,
    type text NOT NULL,
    severity text NOT NULL,
    reason text NOT NULL,
    physnet text NOT NULL,
    chassis text,
    project_id uuid,
    network_id uuid,
    from_chassis text,
    to_chassis text
);

CREATE TABLE IF NOT EXISTS openkvm.gateway_webhook (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    endpoint_id uuid NOT NULL UNIQUE,
    url text NOT NULL
);
CREATE TABLE IF NOT EXISTS openkvm.webhook_deliveries (
    event_id bigint PRIMARY KEY REFERENCES openkvm.gateway_events,
    endpoint_id uuid NOT NULL, -- 配置替换后保留投递时的端点 ID。
    destination_origin text NOT NULL,
    state text NOT NULL CHECK (state IN ('pending', 'sending', 'retrying', 'delivered', 'failed', 'cancelled')),
    created_at timestamptz NOT NULL,
    next_attempt_at timestamptz,
    lease_expires_at timestamptz
);
CREATE INDEX IF NOT EXISTS webhook_due_idx ON openkvm.webhook_deliveries (next_attempt_at, event_id)
    WHERE state IN ('pending', 'retrying');
CREATE INDEX IF NOT EXISTS webhook_lease_idx ON openkvm.webhook_deliveries (lease_expires_at, event_id)
    WHERE state = 'sending';
CREATE TABLE IF NOT EXISTS openkvm.webhook_attempts (
    event_id bigint NOT NULL REFERENCES openkvm.webhook_deliveries ON DELETE CASCADE,
    attempt_no integer NOT NULL CHECK (attempt_no > 0),
    started_at timestamptz NOT NULL,
    finished_at timestamptz,
    result text NOT NULL,
    http_status integer CHECK (http_status BETWEEN 100 AND 599),
    PRIMARY KEY (event_id, attempt_no)
);

-- 首次写入。重复运行时保留后续调整的配额、节点开关及已删除的默认项目。
DO $seed$
BEGIN
    INSERT INTO openkvm.schema_versions (version) VALUES (1) ON CONFLICT DO NOTHING;
    IF FOUND THEN
        INSERT INTO openkvm.nodes (id, name, uri) VALUES ('local', 'local', 'qemu:///system');
        INSERT INTO openkvm.projects (name) VALUES ('default');
    END IF;
END;
$seed$;

-- Upgrade existing version 1 installations in the same initialization transaction.
DO $v2$
BEGIN
    INSERT INTO openkvm.schema_versions (version) VALUES (2) ON CONFLICT DO NOTHING;
    IF FOUND THEN
        -- Keep snapshot provenance after its compute node has been retired.
        ALTER TABLE openkvm.resources DROP CONSTRAINT resources_node_id_fkey,
            ADD COLUMN required_node_id text GENERATED ALWAYS AS
            (CASE WHEN kind <> 'images' OR operation IN ('snapshot','cancel_snapshot') THEN node_id END)
            STORED REFERENCES openkvm.nodes DEFERRABLE INITIALLY DEFERRED;
        -- A single state callback can release references and delete their
        -- former targets. Check the resulting graph at transaction commit.
        ALTER TABLE openkvm.resources
            ALTER CONSTRAINT resources_project_id_fkey DEFERRABLE INITIALLY DEFERRED,
            ALTER CONSTRAINT resources_project_id_bound_server_id_fkey DEFERRABLE INITIALLY DEFERRED,
            ALTER CONSTRAINT resources_project_id_bound_network_id_fkey DEFERRABLE INITIALLY DEFERRED;
        -- PostgreSQL timestamps have microsecond precision. Webhook retries
        -- must reproduce the original gateway event timestamp down to nanoseconds.
        ALTER TABLE openkvm.gateway_events ADD COLUMN observed_ns smallint NOT NULL DEFAULT 0
            CHECK (observed_ns BETWEEN 0 AND 999);
        ALTER TABLE openkvm.projects ALTER servers TYPE bigint, ALTER vcpus TYPE bigint,
            ALTER networks TYPE bigint, ALTER images TYPE bigint,
            ALTER volumes TYPE bigint, ALTER floating_ips TYPE bigint;
    END IF;
END;
$v2$;

ALTER TABLE openkvm.users ADD COLUMN IF NOT EXISTS config_password_hash text NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS configured_admin_idx ON openkvm.users ((true)) WHERE config_password_hash <> '';
INSERT INTO openkvm.schema_versions (version) VALUES (3) ON CONFLICT DO NOTHING;

-- 可选：首次创建应用管理员时，在同一连接中设置 openkvm.admin_salt 和
-- openkvm.admin_hash 后运行本文件。两个值均为 64 位小写十六进制字符串。
-- 凭据算法与 internal/controlplane/auth.go 一致。Python 3 生成示例：
--   import getpass, hashlib, secrets
--   password = getpass.getpass('OpenKVM admin password: ').encode('utf-8')
--   assert 12 <= len(password) <= 1024
--   salt = secrets.token_hex(32)
--   digest = hashlib.pbkdf2_hmac('sha256', password, salt.encode('ascii'), 600000, 32).hex()
--   print("SET openkvm.admin_salt = '%s'; SET openkvm.admin_hash = '%s';" % (salt, digest))
-- 在 psql 中执行生成的 SET，然后执行 \i init.sql。已有账号时保留原有凭据与成员关系。
DO $admin$
DECLARE
    salt text := nullif(current_setting('openkvm.admin_salt', true), '');
    digest text := nullif(current_setting('openkvm.admin_hash', true), '');
    admin_id uuid;
    default_project uuid;
BEGIN
    IF salt IS NULL AND digest IS NULL THEN
        RETURN;
    END IF;
    IF salt IS NULL OR digest IS NULL OR salt !~ '^[0-9a-f]{64}$' OR digest !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'openkvm.admin_salt and openkvm.admin_hash must both be 64 lowercase hexadecimal characters';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM openkvm.users) THEN
        SELECT id INTO STRICT default_project FROM openkvm.projects WHERE name = 'default';
        INSERT INTO openkvm.users (name, admin, password_salt, password_hash)
            VALUES ('admin', true, salt, digest) RETURNING id INTO admin_id;
        INSERT INTO openkvm.project_members (project_id, user_id) VALUES (default_project, admin_id);
    END IF;
END;
$admin$;
COMMIT;
