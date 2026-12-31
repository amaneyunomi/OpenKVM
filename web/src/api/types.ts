export interface User {
  id: string
  name: string
  admin: boolean
  disabled: boolean
}

export interface LoginResponse {
  token: string
  expires_at: string
  user: User
}

// POST /v1/projects/{project}/images/{id}/download-tickets
export interface DownloadTicket {
  url: string
  expires_at: string
}

export interface HealthResponse {
  status: string
}

export interface Quota {
  servers: number
  vcpus: number
  memory_mib: number
  disk_gib: number
  networks: number
  images: number
  volumes: number
  floating_ips: number
}

export interface QuotaResponse {
  limit: Quota
  used: Quota
}

export interface Project {
  id: string
  name: string
  members: Record<string, boolean>
  quota: Quota
}

export type SecurityDirection = 'ingress' | 'egress'
export type SecurityProtocol = 'any' | 'tcp' | 'udp' | 'icmp'

export interface SecurityRule {
  direction: SecurityDirection
  protocol: SecurityProtocol
  remote_cidr?: string
  port_min?: number
  port_max?: number
}

export interface NetworkPort {
  ipv4: string
  mac: string
  chassis: string
}

export interface FloatingIPInfo {
  address: string
  server_id?: string
  network_id?: string
}

export type MigrationMode = 'cold' | 'live'
export type MigrationStage =
  | 'queued'
  | 'transferring'
  | 'committing'
  | 'succeeded'
  | 'rolled_back'

export interface Migration {
  id: string
  mode: MigrationMode
  source_node_id: string
  target_node_id: string
  stage: MigrationStage
  message?: string
  created_at: string
  finished_at?: string
  udp_guard?: boolean
  udp_recovery?: boolean
  target_chassis?: string
}

export type ResourceKind =
  | 'servers'
  | 'images'
  | 'networks'
  | 'volumes'
  | 'security-groups'
  | 'floating-ips'

export type ResourcePhase =
  | 'pending'
  | 'ready'
  | 'error'
  | 'awaiting_upload'
  | 'uploading'

export type PowerAction =
  | 'start'
  | 'shutdown'
  | 'stop'
  | 'reboot'
  | 'suspend'
  | 'resume'

export interface ServerCreateSpec {
  security_group_ids?: string[]
  disk_gib: number
  vcpus: number
  memory_mib: number
  image_id: string
  network_id: string
  volume_ids?: string[]
  ssh_public_key?: string
}

export const diskFormats = ['raw', 'qcow2', 'vhdx', 'vmdk'] as const
export type DiskFormat = typeof diskFormats[number]
export type ImageFormat = DiskFormat | 'iso'

export interface ResourceSpec extends Partial<ServerCreateSpec> {
  image_format?: ImageFormat
  virtual_size_bytes?: number
  network_mode?: 'ovn' | 'nat'
  size_bytes?: number
  rules?: SecurityRule[]
}

export interface CreateResourceRequests {
  servers: { name: string; spec: ServerCreateSpec }
  images: { name: string; spec: { size_bytes: number; image_format?: ImageFormat } }
  volumes: { name: string; spec: { disk_gib: number } }
  networks: { name: string; spec?: Pick<ResourceSpec, 'network_mode'> }
  'security-groups': { name: string; spec?: Pick<ResourceSpec, 'rules'> }
}

export interface Resource {
  id: string
  project_id: string
  kind: ResourceKind | string
  name: string
  spec: ResourceSpec
  status: ResourcePhase | string
  operation?: string
  error?: string
  node_id?: string
  network_nodes?: string[]
  port?: NetworkPort
  migration?: Migration
  floating_ip?: FloatingIPInfo
  uplink_ipv4?: string
  pending_security_group_ids?: string[]
  source_server_id?: string
  change_volume_id?: string
  cidr?: string
  sha256?: string
  /**
   * RFC 3339 timestamp with variable fractional-second digits.
   * PostgreSQL readbacks have microsecond precision and may differ in trailing digits from POST responses;
   * always correlate responses using `id`.
   */
  created_at: string
}

export interface ServerRuntime {
  power_state: string
}

export interface ComputeCapacity {
  vcpus: number
  memory_mib: number
}

export interface NodeView {
  id: string
  name: string
  uri: string
  host_uuid?: string
  enabled: boolean
  online: boolean
  checked_at?: string
  total: ComputeCapacity
  reserved: ComputeCapacity
  available: ComputeCapacity
  shared_disk_available_gib: number
  ovn_chassis?: string
}

export interface NodeRecord {
  id: string
  name: string
  uri: string
  host_uuid?: string
  enabled: boolean
}

export interface GatewayStatus {
  chassis: string
  interface?: string
  physnet: string
  upstream: string
  priority: number
  interface_state: 'up' | 'down' | 'unknown' | string
  upstream_state: 'reachable' | 'unreachable' | 'unknown' | string
  health: string
  probe_reason?: string
  checked_at?: string
  fault_since?: string
  fault_reason?: string
  recovered_at?: string
  stale: boolean
}

export interface GatewayOwner {
  network_id: string
  project_id: string
  state: string
  active_chassis?: string
  observed_at?: string
}

export interface GatewayDashboard {
  gateways: GatewayStatus[]
  networks: GatewayOwner[]
  ownership_monitor: string
}

export interface GatewayEvent {
  /** Monotonically increasing numeric ID (list queries return descending order, gaps possible). */
  id: number
  /** UTC RFC 3339 timestamp preserving original nanosecond precision. */
  observed_at: string
  type: string
  severity: string
  reason: string
  physnet: string
  chassis?: string
  network_id?: string
  project_id?: string
  from_chassis?: string
  to_chassis?: string
}

export interface GatewayWebhook {
  id?: string
  url?: string
}

export interface WebhookAttempt {
  started_at: string
  finished_at?: string
  result: string
  http_status?: number
}

export type WebhookDeliveryState =
  | 'pending'
  | 'sending'
  | 'retrying'
  | 'delivered'
  | 'failed'
  | 'cancelled'

export interface WebhookDelivery {
  /** Associated gateway event ID (list queries return descending order, gaps possible). */
  event_id: number
  event_type: string
  endpoint_id: string
  destination_origin: string
  state: WebhookDeliveryState | string
  created_at: string
  next_attempt_at?: string
  attempts: WebhookAttempt[]
}

export interface GatewayPageParams {
  /** Default 50 on server, valid range 1–200. */
  limit?: number
  /** Cursor ID from the last item of the previous page (id for events, event_id for deliveries). */
  before?: number
}

export function serverOwnerNode(server: Pick<Resource, 'node_id'>): string {
  return server.node_id || 'local'
}
