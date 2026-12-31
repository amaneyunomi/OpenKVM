import { request, startBrowserDownload, uploadBinaryWithProgress, type UploadProgress } from './client'
import type {
  CreateResourceRequests,
  DiskFormat,
  DownloadTicket,
  GatewayDashboard,
  GatewayEvent,
  GatewayPageParams,
  GatewayStatus,
  GatewayWebhook,
  HealthResponse,
  LoginResponse,
  MigrationMode,
  NodeRecord,
  NodeView,
  PowerAction,
  Project,
  Quota,
  QuotaResponse,
  Resource,
  ResourceKind,
  SecurityRule,
  ServerRuntime,
  User,
  WebhookDelivery,
} from './types'

export const GATEWAY_PAGE_DEFAULT_LIMIT = 50
export const GATEWAY_PAGE_MIN_LIMIT = 1
export const GATEWAY_PAGE_MAX_LIMIT = 200

export function buildGatewayPageQuery(params: GatewayPageParams = {}): string {
  const qs = new URLSearchParams()
  if (params.limit !== undefined && Number.isFinite(params.limit)) {
    const clamped = Math.min(
      GATEWAY_PAGE_MAX_LIMIT,
      Math.max(GATEWAY_PAGE_MIN_LIMIT, Math.trunc(params.limit)),
    )
    qs.set('limit', String(clamped))
  }
  if (params.before !== undefined && Number.isFinite(params.before)) {
    const cursor = Math.trunc(params.before)
    if (cursor > 0) {
      qs.set('before', String(cursor))
    }
  }
  const encoded = qs.toString()
  return encoded ? `?${encoded}` : ''
}

const p = (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}`

export const api = {
  healthz(signal?: AbortSignal) {
    return request<HealthResponse>('/healthz', { signal, skipUnauthorizedHandler: true })
  },

  login(name: string, password: string, signal?: AbortSignal) {
    return request<LoginResponse>('/v1/sessions', {
      method: 'POST',
      json: { name, password },
      signal,
      skipUnauthorizedHandler: true,
    })
  },

  logout(token: string) {
    return request<void>('/v1/sessions/current', {
      method: 'DELETE',
      token,
      skipUnauthorizedHandler: true,
    })
  },

  me(token: string, signal?: AbortSignal) {
    return request<User>('/v1/me', { token, signal })
  },

  // Projects
  listProjects(token: string, signal?: AbortSignal) {
    return request<Project[]>('/v1/projects', { token, signal })
  },

  createProject(token: string, name: string, signal?: AbortSignal) {
    return request<Project>('/v1/projects', { method: 'POST', token, json: { name }, signal })
  },

  deleteProject(token: string, projectId: string) {
    return request<void>(p(projectId), { method: 'DELETE', token })
  },

  addProjectMember(token: string, projectId: string, userId: string) {
    return request<void>(`${p(projectId)}/members/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      token,
    })
  },

  removeProjectMember(token: string, projectId: string, userId: string) {
    return request<void>(`${p(projectId)}/members/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      token,
    })
  },

  getQuota(token: string, projectId: string, signal?: AbortSignal) {
    return request<QuotaResponse>(`${p(projectId)}/quota`, { token, signal })
  },

  updateQuota(token: string, projectId: string, quota: Quota) {
    return request<QuotaResponse>(`${p(projectId)}/quota`, {
      method: 'PUT',
      token,
      json: quota,
    })
  },

  // Project resources (servers, images, networks, volumes, security-groups, floating-ips)
  listResources(token: string, projectId: string, kind: ResourceKind, signal?: AbortSignal) {
    return request<Resource[]>(`${p(projectId)}/${kind}`, { token, signal })
  },

  getResource(
    token: string,
    projectId: string,
    kind: ResourceKind,
    id: string,
    signal?: AbortSignal,
  ) {
    return request<Resource>(`${p(projectId)}/${kind}/${encodeURIComponent(id)}`, {
      token,
      signal,
    })
  },

  createResource<K extends keyof CreateResourceRequests>(
    token: string,
    projectId: string,
    kind: K,
    body: CreateResourceRequests[K],
    signal?: AbortSignal,
  ) {
    return request<Resource>(`${p(projectId)}/${kind}`, {
      method: 'POST',
      token,
      json: body,
      signal,
    })
  },

  deleteResource(
    token: string,
    projectId: string,
    kind: Exclude<ResourceKind, 'floating-ips'>,
    id: string,
  ) {
    return request<Resource>(`${p(projectId)}/${kind}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      token,
    })
  },

  retryResource(token: string, projectId: string, kind: ResourceKind, id: string) {
    return request<void>(
      `${p(projectId)}/${kind}/${encodeURIComponent(id)}/actions/retry`,
      { method: 'POST', token },
    )
  },

  // Servers & runtime & actions
  getServerRuntime(token: string, projectId: string, serverId: string, signal?: AbortSignal) {
    return request<ServerRuntime>(
      `${p(projectId)}/servers/${encodeURIComponent(serverId)}/runtime`,
      { token, signal },
    )
  },

  serverPowerAction(
    token: string,
    projectId: string,
    serverId: string,
    action: PowerAction,
  ) {
    return request<void>(
      `${p(projectId)}/servers/${encodeURIComponent(serverId)}/actions/${action}`,
      { method: 'POST', token },
    )
  },

  attachVolume(token: string, projectId: string, serverId: string, volumeId: string) {
    return request<Resource>(
      `${p(projectId)}/servers/${encodeURIComponent(serverId)}/volumes/${encodeURIComponent(volumeId)}`,
      { method: 'PUT', token },
    )
  },

  detachVolume(token: string, projectId: string, serverId: string, volumeId: string) {
    return request<Resource>(
      `${p(projectId)}/servers/${encodeURIComponent(serverId)}/volumes/${encodeURIComponent(volumeId)}`,
      { method: 'DELETE', token },
    )
  },

  consoleURL(projectId: string, serverId: string) {
    const url = new URL(`${p(projectId)}/servers/${encodeURIComponent(serverId)}/console`, window.location.origin)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return url.href
  },

  ejectISO(token: string, projectId: string, serverId: string) {
    return request<Resource>(`${p(projectId)}/servers/${encodeURIComponent(serverId)}/installation-media`,
      { method: 'DELETE', token })
  },

  enableConsole(token: string, projectId: string, serverId: string) {
    return request<void>(`${p(projectId)}/servers/${encodeURIComponent(serverId)}/actions/enable-console`,
      { method: 'POST', token })
  },

  createSnapshot(token: string, projectId: string, serverId: string, name: string, format?: DiskFormat) {
    return request<Resource>(
      `${p(projectId)}/servers/${encodeURIComponent(serverId)}/snapshots`,
      { method: 'POST', token, json: { name, image_format: format } },
    )
  },

  migrateServer(
    token: string,
    projectId: string,
    serverId: string,
    targetNodeId: string,
    mode: MigrationMode,
  ) {
    return request<Resource>(
      `${p(projectId)}/servers/${encodeURIComponent(serverId)}/migrations`,
      {
        method: 'POST',
        token,
        json: { target_node_id: targetNodeId, mode },
      },
    )
  },

  replaceServerSecurityGroups(
    token: string,
    projectId: string,
    serverId: string,
    securityGroupIds: string[],
  ) {
    return request<Resource>(
      `${p(projectId)}/servers/${encodeURIComponent(serverId)}/security-groups`,
      {
        method: 'PUT',
        token,
        json: { security_group_ids: securityGroupIds },
      },
    )
  },

  // Images upload & download
  uploadImageData(
    token: string,
    projectId: string,
    imageId: string,
    file: File,
    options?: { signal?: AbortSignal; onProgress?: (progress: UploadProgress) => void },
  ) {
    return uploadBinaryWithProgress<Resource>(
      `${p(projectId)}/images/${encodeURIComponent(imageId)}/data`,
      token,
      file,
      options,
    )
  },

  async downloadImageData(
    token: string,
    projectId: string,
    imageId: string,
    filename: string,
    signal?: AbortSignal,
  ) {
    const ticket = await request<DownloadTicket>(
      `${p(projectId)}/images/${encodeURIComponent(imageId)}/download-tickets`,
      { method: 'POST', token, signal },
    )
    startBrowserDownload(ticket.url, filename)
  },

  // Security groups
  replaceSecurityGroupRules(
    token: string,
    projectId: string,
    groupId: string,
    rules: SecurityRule[],
  ) {
    return request<Resource>(
      `${p(projectId)}/security-groups/${encodeURIComponent(groupId)}/rules`,
      { method: 'PUT', token, json: { rules } },
    )
  },

  // Floating IPs
  allocateFloatingIP(token: string, projectId: string, name?: string) {
    const body = name && name.trim() ? { name: name.trim() } : {}
    return request<Resource>(`${p(projectId)}/floating-ips`, {
      method: 'POST',
      token,
      json: body,
    })
  },

  bindFloatingIP(token: string, projectId: string, floatingIpId: string, serverId: string) {
    return request<Resource>(
      `${p(projectId)}/floating-ips/${encodeURIComponent(floatingIpId)}/binding`,
      { method: 'PUT', token, json: { server_id: serverId } },
    )
  },

  unbindFloatingIP(token: string, projectId: string, floatingIpId: string) {
    return request<Resource>(
      `${p(projectId)}/floating-ips/${encodeURIComponent(floatingIpId)}/binding`,
      { method: 'DELETE', token },
    )
  },

  releaseFloatingIP(token: string, projectId: string, floatingIpId: string) {
    return request<void>(
      `${p(projectId)}/floating-ips/${encodeURIComponent(floatingIpId)}`,
      { method: 'DELETE', token },
    )
  },

  // Admin: Users
  listUsers(token: string, signal?: AbortSignal) {
    return request<User[]>('/v1/users', { token, signal })
  },

  createUser(
    token: string,
    payload: { name: string; password: string; admin?: boolean },
  ) {
    return request<User>('/v1/users', { method: 'POST', token, json: payload })
  },

  updateUser(
    token: string,
    userId: string,
    payload: { password?: string; disabled?: boolean },
  ) {
    return request<User>(`/v1/users/${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      token,
      json: payload,
    })
  },

  deleteUser(token: string, userId: string) {
    return request<void>(`/v1/users/${encodeURIComponent(userId)}`, {
      method: 'DELETE',
      token,
    })
  },

  // Admin: Nodes & Host
  getHostInfo(token: string, signal?: AbortSignal) {
    return request<Record<string, string>>('/v1/host', { token, signal })
  },

  listNodes(token: string, signal?: AbortSignal) {
    return request<NodeView[]>('/v1/nodes', { token, signal })
  },

  getNode(token: string, nodeId: string, signal?: AbortSignal) {
    return request<NodeView>(`/v1/nodes/${encodeURIComponent(nodeId)}`, { token, signal })
  },

  registerNode(token: string, name: string, uri: string) {
    return request<NodeRecord>('/v1/nodes', {
      method: 'POST',
      token,
      json: { name, uri },
    })
  },

  setNodeEnabled(token: string, nodeId: string, enabled: boolean) {
    return request<NodeRecord>(`/v1/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      token,
      json: { enabled },
    })
  },

  retireNode(token: string, nodeId: string) {
    return request<void>(`/v1/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'DELETE',
      token,
    })
  },

  // Admin: Gateways & Webhooks
  getGateways(token: string, signal?: AbortSignal) {
    return request<GatewayDashboard>('/v1/gateways', { token, signal })
  },

  getGatewayAlerts(token: string, signal?: AbortSignal) {
    return request<GatewayStatus[]>('/v1/gateways/alerts', { token, signal })
  },

  getGatewayEvents(
    token: string,
    params: GatewayPageParams = {},
    signal?: AbortSignal,
  ) {
    const suffix = buildGatewayPageQuery(params)
    return request<GatewayEvent[]>(`/v1/gateways/events${suffix}`, { token, signal })
  },

  getGatewayWebhook(token: string, signal?: AbortSignal) {
    return request<GatewayWebhook>('/v1/gateways/webhook', { token, signal })
  },

  setGatewayWebhook(token: string, url: string) {
    return request<GatewayWebhook>('/v1/gateways/webhook', {
      method: 'PUT',
      token,
      json: { url },
    })
  },

  deleteGatewayWebhook(token: string) {
    return request<void>('/v1/gateways/webhook', { method: 'DELETE', token })
  },

  listWebhookDeliveries(
    token: string,
    params: GatewayPageParams = {},
    signal?: AbortSignal,
  ) {
    const suffix = buildGatewayPageQuery(params)
    return request<WebhookDelivery[]>(`/v1/gateways/webhook/deliveries${suffix}`, {
      token,
      signal,
    })
  },

  getWebhookDelivery(token: string, eventId: number, signal?: AbortSignal) {
    return request<WebhookDelivery>(
      `/v1/gateways/webhook/deliveries/${encodeURIComponent(String(eventId))}`,
      { token, signal },
    )
  },

  retryWebhookDelivery(token: string, eventId: number) {
    return request<WebhookDelivery>(
      `/v1/gateways/webhook/deliveries/${encodeURIComponent(String(eventId))}/actions/retry`,
      { method: 'POST', token },
    )
  },
}
