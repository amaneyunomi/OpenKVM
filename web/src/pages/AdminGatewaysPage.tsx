import React, { useEffect, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Divider,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material'
import ChevronRightIcon from '@mui/icons-material/ChevronRight'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined'
import HubOutlinedIcon from '@mui/icons-material/HubOutlined'
import NotificationsNoneIcon from '@mui/icons-material/NotificationsNone'
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import RouterOutlinedIcon from '@mui/icons-material/RouterOutlined'
import WarningAmberOutlinedIcon from '@mui/icons-material/WarningAmberOutlined'
import { api, GATEWAY_PAGE_DEFAULT_LIMIT } from '../api/endpoints'
import { formatApiError, isAbortError } from '../api/client'
import type {
  GatewayDashboard,
  GatewayEvent,
  GatewayStatus,
  GatewayWebhook,
  WebhookDelivery,
} from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { DeliveryStateBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatTime } from '../utils/format'

function mergeDescendingByKey<T>(
  existing: T[],
  incoming: T[],
  getKey: (item: T) => number,
): T[] {
  const byKey = new Map<number, T>()
  for (const item of existing) {
    byKey.set(getKey(item), item)
  }
  for (const item of incoming) {
    byKey.set(getKey(item), item)
  }
  return Array.from(byKey.values()).sort((a, b) => getKey(b) - getKey(a))
}

function hasMoreGatewayItems<T>(
  items: T[],
  pageSize: number,
  getKey: (item: T) => number,
): boolean {
  if (items.length < pageSize) return false
  const last = items[items.length - 1]
  return Boolean(last && getKey(last) > 1)
}

export function AdminGatewaysPage() {
  const { token, user } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:admin:gateways`
  const {
    data: dashboard,
    loading,
    error,
    reload,
  } = useScopedQuery<GatewayDashboard>(
    scopeKey,
    (signal) => api.getGateways(token!, signal),
    { enabled: Boolean(token && user?.admin) },
  )

  const { data: alerts, reload: reloadAlerts } = useScopedQuery<GatewayStatus[]>(
    `${scopeKey}:alerts`,
    (signal) => api.getGatewayAlerts(token!, signal),
    { enabled: Boolean(token && user?.admin) },
  )

  const [events, setEvents] = useState<GatewayEvent[]>([])
  const [eventsLoading, setEventsLoading] = useState(false)
  const [eventsHasMore, setEventsHasMore] = useState(false)

  const [webhook, setWebhook] = useState<GatewayWebhook>({})
  const [webhookUrlInput, setWebhookUrlInput] = useState('')
  const [webhookSaving, setWebhookSaving] = useState(false)

  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([])
  const [deliveriesLoading, setDeliveriesLoading] = useState(false)
  const [deliveriesHasMore, setDeliveriesHasMore] = useState(false)
  const [selectedDelivery, setSelectedDelivery] = useState<WebhookDelivery | null>(null)
  const [retryingEventId, setRetryingEventId] = useState<number | null>(null)

  const loadInitialEventsAndWebhook = async (signal?: AbortSignal) => {
    if (!token || !user?.admin) return
    setEventsLoading(true)
    setDeliveriesLoading(true)
    try {
      const [evList, wh, delList] = await Promise.all([
        api.getGatewayEvents(token, { limit: GATEWAY_PAGE_DEFAULT_LIMIT }, signal),
        api.getGatewayWebhook(token, signal),
        api.listWebhookDeliveries(token, { limit: GATEWAY_PAGE_DEFAULT_LIMIT }, signal),
      ])
      if (signal?.aborted) return
      setEvents(evList)
      setEventsHasMore(hasMoreGatewayItems(evList, GATEWAY_PAGE_DEFAULT_LIMIT, (ev) => ev.id))
      setWebhook(wh)
      setWebhookUrlInput(wh.url || '')
      setDeliveries(delList)
      setDeliveriesHasMore(
        hasMoreGatewayItems(delList, GATEWAY_PAGE_DEFAULT_LIMIT, (d) => d.event_id),
      )
    } catch (err) {
      if (!isAbortError(err)) {
        pushToast({ kind: 'error', title: '加载网关事件或 Webhook 失败', detail: formatApiError(err) })
      }
    } finally {
      if (!signal?.aborted) {
        setEventsLoading(false)
        setDeliveriesLoading(false)
      }
    }
  }

  useEffect(() => {
    if (!token || !user?.admin) return
    const controller = new AbortController()
    void loadInitialEventsAndWebhook(controller.signal)
    return () => controller.abort()
  }, [token, user?.admin])

  if (!user?.admin) {
    return (
      <Alert severity="warning" role="alert">
        权限不足 (403)：仅管理员可访问网关健康与通知。
      </Alert>
    )
  }

  const handleLoadMoreEvents = async () => {
    if (!token || events.length === 0 || eventsLoading) return
    const lastId = events[events.length - 1].id
    setEventsLoading(true)
    try {
      const more = await api.getGatewayEvents(token, {
        limit: GATEWAY_PAGE_DEFAULT_LIMIT,
        before: lastId,
      })
      setEvents((prev) => mergeDescendingByKey(prev, more, (ev) => ev.id))
      setEventsHasMore(hasMoreGatewayItems(more, GATEWAY_PAGE_DEFAULT_LIMIT, (ev) => ev.id))
    } catch (err) {
      pushToast({ kind: 'error', title: '加载更多事件失败', detail: formatApiError(err) })
    } finally {
      setEventsLoading(false)
    }
  }

  const handleLoadMoreDeliveries = async () => {
    if (!token || deliveries.length === 0 || deliveriesLoading) return
    const lastEventId = deliveries[deliveries.length - 1].event_id
    setDeliveriesLoading(true)
    try {
      const more = await api.listWebhookDeliveries(token, {
        limit: GATEWAY_PAGE_DEFAULT_LIMIT,
        before: lastEventId,
      })
      setDeliveries((prev) => mergeDescendingByKey(prev, more, (d) => d.event_id))
      setDeliveriesHasMore(
        hasMoreGatewayItems(more, GATEWAY_PAGE_DEFAULT_LIMIT, (d) => d.event_id),
      )
    } catch (err) {
      pushToast({ kind: 'error', title: '加载更多投递记录失败', detail: formatApiError(err) })
    } finally {
      setDeliveriesLoading(false)
    }
  }

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !webhookUrlInput.trim() || webhookSaving) return
    setWebhookSaving(true)
    try {
      const saved = await api.setGatewayWebhook(token, webhookUrlInput.trim())
      setWebhook(saved)
      pushToast({ kind: 'success', title: '网关 Webhook 接收地址已保存' })
    } catch (err) {
      pushToast({ kind: 'error', title: '保存 Webhook 失败', detail: formatApiError(err) })
    } finally {
      setWebhookSaving(false)
    }
  }

  const handleDeleteWebhook = async () => {
    if (!token || webhookSaving) return
    setWebhookSaving(true)
    try {
      await api.deleteGatewayWebhook(token)
      setWebhook({})
      setWebhookUrlInput('')
      pushToast({ kind: 'info', title: '已停用网关 Webhook 通知' })
    } catch (err) {
      pushToast({ kind: 'error', title: '停用失败', detail: formatApiError(err) })
    } finally {
      setWebhookSaving(false)
    }
  }

  const handleInspectDelivery = async (eventId: number) => {
    if (!token) return
    try {
      const detail = await api.getWebhookDelivery(token, eventId)
      setSelectedDelivery(detail)
    } catch (err) {
      pushToast({ kind: 'error', title: '读取投递详情失败', detail: formatApiError(err) })
    }
  }

  const handleRetryDelivery = async (eventId: number) => {
    if (!token || retryingEventId) return
    setRetryingEventId(eventId)
    try {
      const updated = await api.retryWebhookDelivery(token, eventId)
      setDeliveries((prev) => prev.map((d) => (d.event_id === eventId ? updated : d)))
      if (selectedDelivery?.event_id === eventId) {
        setSelectedDelivery(updated)
      }
      pushToast({
        kind: 'info',
        title: `已提交投递重试 (事件 #${eventId})`,
        detail: `当前状态: ${updated.state}`,
      })
    } catch (err) {
      pushToast({
        kind: 'error',
        title: `重试投递失败 (事件 #${eventId})`,
        detail: formatApiError(err),
      })
      void loadInitialEventsAndWebhook()
    } finally {
      setRetryingEventId(null)
    }
  }

  return (
    <Box>
      <PageHeader
        title="网关健康、事件与 Webhook 通知 (管理员)"
        subtitle={
          <>
            按网关接口载波、上游可达性、健康结论与采样过期 (<code>stale</code>) 分栏展示，并按租户网络显示活动网关。
          </>
        }
        actions={
          <Button
            variant="outlined"
            color="secondary"
            startIcon={<RefreshIcon className={loading ? 'spin' : ''} />}
            onClick={() => {
              void reload()
              void reloadAlerts()
              void loadInitialEventsAndWebhook()
            }}
          >
            全部刷新
          </Button>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      <Stack spacing={2.5}>
        {loading && !dashboard ? (
          <LoadingState message="正在读取网关健康状态与活动归属…" />
        ) : dashboard ? (
          <>
            {/* Alerts */}
            <Card>
              <CardContent>
                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  spacing={1}
                  sx={{ justifyContent: "space-between", alignItems: { xs: 'flex-start', sm: 'center' }, mb: 2 }}
                >
                  <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <WarningAmberOutlinedIcon fontSize="small" color="warning" />
                    <Typography variant="h2" component="h2">
                      未恢复告警 ({alerts?.length ?? 0})
                    </Typography>
                  </Stack>
                  <Chip
                    size="small"
                    variant="outlined"
                    label={`南向订阅 (ownership_monitor): ${dashboard.ownership_monitor || 'unknown'}`}
                  />
                </Stack>
                {!alerts || alerts.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    当前无未恢复的网关故障告警。
                  </Typography>
                ) : (
                  <TableContainer component={Paper} variant="outlined">
                    <Table size="small" sx={{ minWidth: 740 }}>
                      <TableHead>
                        <TableRow>
                          <TableCell>Chassis</TableCell>
                          <TableCell>接口</TableCell>
                          <TableCell>故障开始 (fault_since)</TableCell>
                          <TableCell>故障原因 (fault_reason)</TableCell>
                          <TableCell>最近采样 (checked_at)</TableCell>
                          <TableCell>采样新鲜度</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {alerts.map((a) => (
                          <TableRow key={a.chassis} hover>
                            <TableCell>
                              <code className="mono-id">{a.chassis}</code>
                            </TableCell>
                            <TableCell>
                              <code className="mono-id">{a.interface || '—'}</code>
                            </TableCell>
                            <TableCell>{formatTime(a.fault_since)}</TableCell>
                            <TableCell>
                              <Chip
                                size="small"
                                color="error"
                                variant="outlined"
                                label={a.fault_reason || '—'}
                              />
                            </TableCell>
                            <TableCell>
                              <Typography variant="body2" color="text.secondary">
                                {formatTime(a.checked_at)}
                              </Typography>
                            </TableCell>
                            <TableCell>
                              <Chip
                                size="small"
                                variant="outlined"
                                color={a.stale ? 'warning' : 'success'}
                                label={a.stale ? '采样已过期 (stale)' : '实时'}
                              />
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </TableContainer>
                )}
              </CardContent>
            </Card>

            {/* Gateway Probe Status */}
            <Card>
              <CardContent>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                  <RouterOutlinedIcon fontSize="small" color="primary" />
                  <Typography variant="h2" component="h2">
                    候选网关探活状态 ({dashboard.gateways.length})
                  </Typography>
                </Stack>
                {dashboard.gateways.length === 0 ? (
                  <EmptyState title="未配置外部网关候选列表" />
                ) : (
                  <TableContainer component={Paper} variant="outlined">
                    <Table size="small" sx={{ minWidth: 780 }}>
                      <TableHead>
                        <TableRow>
                          <TableCell>Chassis / 优先级</TableCell>
                          <TableCell>Physnet / 接口</TableCell>
                          <TableCell>接口状态 (interface_state)</TableCell>
                          <TableCell>上游可达性 (upstream_state)</TableCell>
                          <TableCell>健康结论 (health)</TableCell>
                          <TableCell>采样时间 / 过期标记</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {dashboard.gateways.map((gw) => (
                          <TableRow key={gw.chassis} hover>
                            <TableCell>
                              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                {gw.chassis}
                              </Typography>
                              <Typography variant="caption" color="text.secondary">
                                优先级: {gw.priority}
                              </Typography>
                            </TableCell>
                            <TableCell>
                              <Typography variant="body2">{gw.physnet}</Typography>
                              <code className="mono-id">{gw.interface || '—'}</code>
                            </TableCell>
                            <TableCell>
                              <Chip
                                size="small"
                                variant="outlined"
                                color={
                                  gw.interface_state === 'up'
                                    ? 'success'
                                    : gw.interface_state === 'down'
                                      ? 'error'
                                      : 'default'
                                }
                                label={gw.interface_state}
                              />
                            </TableCell>
                            <TableCell>
                              <Chip
                                size="small"
                                variant="outlined"
                                color={
                                  gw.upstream_state === 'reachable'
                                    ? 'success'
                                    : gw.upstream_state === 'unreachable'
                                      ? 'error'
                                      : 'default'
                                }
                                label={gw.upstream_state}
                              />
                              <Typography
                                variant="caption"
                                color="text.secondary"
                                sx={{ display: 'block', mt: 0.25 }}
                              >
                                {gw.upstream}
                              </Typography>
                            </TableCell>
                            <TableCell>
                              <Chip
                                size="small"
                                variant="outlined"
                                color={
                                  gw.health === 'healthy'
                                    ? 'success'
                                    : gw.health === 'fault'
                                      ? 'error'
                                      : 'default'
                                }
                                label={gw.health}
                              />
                              {gw.probe_reason && (
                                <Typography
                                  variant="caption"
                                  color="text.secondary"
                                  sx={{ display: 'block', mt: 0.25 }}
                                >
                                  {gw.probe_reason}
                                </Typography>
                              )}
                            </TableCell>
                            <TableCell>
                              <Typography variant="body2">{formatTime(gw.checked_at)}</Typography>
                              {gw.stale && (
                                <Chip
                                  size="small"
                                  color="warning"
                                  variant="outlined"
                                  label="stale=true"
                                  sx={{ mt: 0.5, height: 22 }}
                                />
                              )}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </TableContainer>
                )}
              </CardContent>
            </Card>

            {/* Network Active Gateway Ownership */}
            <Card>
              <CardContent>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                  <HubOutlinedIcon fontSize="small" color="primary" />
                  <Typography variant="h2" component="h2">
                    各租户网络活动网关归属 ({dashboard.networks.length})
                  </Typography>
                </Stack>
                {dashboard.networks.length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    当前没有已启用浮动 IP 路由器的租户网络。
                  </Typography>
                ) : (
                  <TableContainer component={Paper} variant="outlined">
                    <Table size="small" sx={{ minWidth: 680 }}>
                      <TableHead>
                        <TableRow>
                          <TableCell>项目 ID</TableCell>
                          <TableCell>网络 ID</TableCell>
                          <TableCell>归属状态</TableCell>
                          <TableCell>当前活动节点 (active_chassis)</TableCell>
                          <TableCell>观测时间</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {dashboard.networks.map((n) => (
                          <TableRow key={n.network_id} hover>
                            <TableCell>
                              <code className="mono-id">{n.project_id}</code>
                            </TableCell>
                            <TableCell>
                              <code className="mono-id">{n.network_id}</code>
                            </TableCell>
                            <TableCell>
                              <Chip size="small" variant="outlined" label={n.state} />
                            </TableCell>
                            <TableCell>
                              <code className="mono-id">{n.active_chassis || '—'}</code>
                            </TableCell>
                            <TableCell>
                              <Typography variant="body2" color="text.secondary">
                                {formatTime(n.observed_at)}
                              </Typography>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </TableContainer>
                )}
              </CardContent>
            </Card>
          </>
        ) : null}

        {/* Webhook Config & Deliveries */}
        <Card>
          <CardContent>
            <Stack
              direction={{ xs: 'column', sm: 'row' }}
              spacing={1}
              sx={{ justifyContent: "space-between", alignItems: { xs: 'flex-start', sm: 'center' }, mb: 2 }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <NotificationsNoneIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  网关 Webhook 通知配置与投递记录
                </Typography>
              </Stack>
              {webhook.id && <code className="mono-id">Endpoint ID: {webhook.id}</code>}
            </Stack>

            <Box component="form" onSubmit={handleSaveWebhook} sx={{ mb: 2.5 }}>
              <Stack
                direction={{ xs: 'column', sm: 'row' }}
                spacing={1.5}
                sx={{ alignItems: { xs: 'stretch', sm: 'flex-end' } }}
              >
                <TextField
                  id="webhook-url"
                  label="接收地址 URL (PUT /v1/gateways/webhook)"
                  type="url"
                  value={webhookUrlInput}
                  onChange={(e) => setWebhookUrlInput(e.target.value)}
                  placeholder="https://alerts.example.com/openkvm/gateway"
                  required
                  sx={{ flex: 1 }}
                />
                <Button type="submit" variant="contained" disabled={webhookSaving}>
                  保存配置
                </Button>
                {webhook.url && (
                  <Button
                    variant="outlined"
                    color="error"
                    startIcon={<DeleteOutlineIcon fontSize="small" />}
                    disabled={webhookSaving}
                    onClick={() => void handleDeleteWebhook()}
                  >
                    停用通知
                  </Button>
                )}
              </Stack>
            </Box>

            <Typography variant="subtitle2" sx={{ fontWeight: 600, mb: 1.25 }}>
              投递历史 (按事件 ID 降序)
            </Typography>
            {deliveries.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                暂无 Webhook 投递记录。
              </Typography>
            ) : (
              <>
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small" sx={{ minWidth: 760 }}>
                    <TableHead>
                      <TableRow>
                        <TableCell>事件 ID / 类型</TableCell>
                        <TableCell>目标源站</TableCell>
                        <TableCell>状态</TableCell>
                        <TableCell>尝试次数</TableCell>
                        <TableCell>下次重试</TableCell>
                        <TableCell align="right">操作</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {deliveries.map((d) => (
                        <TableRow key={d.event_id} hover>
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>
                            <code className="mono-id">#{d.event_id}</code> · {d.event_type}
                          </TableCell>
                          <TableCell>
                            <code className="mono-id">{d.destination_origin}</code>
                          </TableCell>
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>
                            <DeliveryStateBadge state={d.state} />
                          </TableCell>
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>{d.attempts?.length ?? 0} 次</TableCell>
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>
                            <Typography variant="body2" color="text.secondary">
                              {formatTime(d.next_attempt_at)}
                            </Typography>
                          </TableCell>
                          <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                            <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                              <Button
                                size="small"
                                variant="outlined"
                                color="secondary"
                                onClick={() => void handleInspectDelivery(d.event_id)}
                              >
                                尝试详情
                              </Button>
                              {d.state === 'failed' && (
                                <Button
                                  size="small"
                                  variant="outlined"
                                  color="warning"
                                  startIcon={<ReplayIcon fontSize="small" />}
                                  disabled={retryingEventId === d.event_id}
                                  onClick={() => void handleRetryDelivery(d.event_id)}
                                >
                                  人工重试
                                </Button>
                              )}
                            </Stack>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
                {deliveriesHasMore && (
                  <Stack direction="row" sx={{ justifyContent: "center", mt: 1.5 }}>
                    <Button
                      size="small"
                      variant="outlined"
                      color="secondary"
                      endIcon={<ChevronRightIcon fontSize="small" />}
                      disabled={deliveriesLoading}
                      onClick={() => void handleLoadMoreDeliveries()}
                    >
                      加载更早投递记录 (before=#{deliveries[deliveries.length - 1].event_id})
                    </Button>
                  </Stack>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* Gateway Events */}
        <Card>
          <CardContent>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
              <RouterOutlinedIcon fontSize="small" color="primary" />
              <Typography variant="h2" component="h2">
                网关故障与切换事件历史
              </Typography>
            </Stack>
            {events.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                暂无网关事件记录。
              </Typography>
            ) : (
              <>
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small" sx={{ minWidth: 680 }}>
                    <TableHead>
                      <TableRow>
                        <TableCell>事件 ID</TableCell>
                        <TableCell>观测时间 (UTC/本地)</TableCell>
                        <TableCell>类型 / 级别</TableCell>
                        <TableCell>原因</TableCell>
                        <TableCell>网络 / 节点切换</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {events.map((ev) => (
                        <TableRow key={ev.id} hover>
                          <TableCell>
                            <code className="mono-id">#{ev.id}</code>
                          </TableCell>
                          <TableCell title={ev.observed_at}>
                            <Typography variant="body2" color="text.secondary">
                              {formatTime(ev.observed_at)}
                            </Typography>
                          </TableCell>
                          <TableCell>
                            <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                {ev.type}
                              </Typography>
                              <Chip size="small" variant="outlined" label={ev.severity} sx={{ height: 22 }} />
                            </Stack>
                          </TableCell>
                          <TableCell>
                            <code className="mono-id">{ev.reason}</code>
                          </TableCell>
                          <TableCell>
                            {ev.network_id && (
                              <Box>
                                网络: <code className="mono-id">{ev.network_id}</code>
                              </Box>
                            )}
                            {(ev.from_chassis || ev.to_chassis) && (
                              <code className="mono-id">
                                {ev.from_chassis || '—'} → {ev.to_chassis || '—'}
                              </code>
                            )}
                            {!ev.network_id && ev.chassis && (
                              <code className="mono-id">{ev.chassis}</code>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
                {eventsHasMore && (
                  <Stack direction="row" sx={{ justifyContent: "center", mt: 1.5 }}>
                    <Button
                      size="small"
                      variant="outlined"
                      color="secondary"
                      endIcon={<ChevronRightIcon fontSize="small" />}
                      disabled={eventsLoading}
                      onClick={() => void handleLoadMoreEvents()}
                    >
                      加载更早事件 (before=#{events[events.length - 1].id})
                    </Button>
                  </Stack>
                )}
              </>
            )}
          </CardContent>
        </Card>
      </Stack>

      <Modal
        open={Boolean(selectedDelivery)}
        title={`投递详情 · 事件 #${selectedDelivery?.event_id ?? ''}`}
        onClose={() => setSelectedDelivery(null)}
        wide
      >
        {selectedDelivery && (
          <Stack spacing={2}>
            <Stack divider={<Divider />} spacing={1}>
              <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                <Typography variant="body2" color="text.secondary">
                  事件类型
                </Typography>
                <Typography variant="body2">{selectedDelivery.event_type}</Typography>
              </Stack>
              <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                <Typography variant="body2" color="text.secondary">
                  Endpoint ID
                </Typography>
                <code className="mono-id">{selectedDelivery.endpoint_id}</code>
              </Stack>
              <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                <Typography variant="body2" color="text.secondary">
                  状态
                </Typography>
                <DeliveryStateBadge state={selectedDelivery.state} />
              </Stack>
              <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                <Typography variant="body2" color="text.secondary">
                  创建时间
                </Typography>
                <Typography variant="body2" title={selectedDelivery.created_at}>
                  {formatTime(selectedDelivery.created_at)}
                </Typography>
              </Stack>
            </Stack>

            <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
              各次尝试记录 (attempts)
            </Typography>
            {(selectedDelivery.attempts ?? []).length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                尚无投递尝试记录。
              </Typography>
            ) : (
              <TableContainer component={Paper} variant="outlined">
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>#</TableCell>
                      <TableCell>开始时间</TableCell>
                      <TableCell>结束时间</TableCell>
                      <TableCell>结果</TableCell>
                      <TableCell>HTTP 状态码</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {selectedDelivery.attempts.map((a, idx) => (
                      <TableRow key={idx} hover>
                        <TableCell>{idx + 1}</TableCell>
                        <TableCell title={a.started_at}>{formatTime(a.started_at)}</TableCell>
                        <TableCell title={a.finished_at}>{formatTime(a.finished_at)}</TableCell>
                        <TableCell>
                          <code className="mono-id">{a.result}</code>
                        </TableCell>
                        <TableCell>{a.http_status || '—'}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
            )}

            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              {selectedDelivery.state === 'failed' && (
                <Button
                  variant="contained"
                  color="warning"
                  startIcon={<ReplayIcon fontSize="small" />}
                  disabled={retryingEventId === selectedDelivery.event_id}
                  onClick={() => void handleRetryDelivery(selectedDelivery.event_id)}
                >
                  人工追加一次重试
                </Button>
              )}
              <Button variant="outlined" color="secondary" onClick={() => setSelectedDelivery(null)}>
                关闭
              </Button>
            </Stack>
          </Stack>
        )}
      </Modal>
    </Box>
  )
}
