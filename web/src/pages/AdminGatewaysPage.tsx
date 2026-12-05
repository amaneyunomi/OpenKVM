import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  Bell,
  ChevronRight,
  Network,
  Radio,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react'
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

function hasMoreGatewayItems<T>(items: T[], pageSize: number, getKey: (item: T) => number): boolean {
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
      setEventsHasMore(
        hasMoreGatewayItems(evList, GATEWAY_PAGE_DEFAULT_LIMIT, (ev) => ev.id),
      )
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
      <div className="page">
        <div className="alert-banner alert-warning" role="alert">
          <div>权限不足 (403)：仅管理员可访问网关健康与通知。</div>
        </div>
      </div>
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
      setEventsHasMore(
        hasMoreGatewayItems(more, GATEWAY_PAGE_DEFAULT_LIMIT, (ev) => ev.id),
      )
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
      setDeliveries((prev) =>
        prev.map((d) => (d.event_id === eventId ? updated : d)),
      )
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
    <div className="page">
      <div className="page-header">
        <div>
          <h1>网关健康、事件与 Webhook 通知 (管理员)</h1>
          <p className="text-muted">
            按网关接口载波、上游可达性、健康结论与采样过期 (<code>stale</code>) 分栏展示，并按租户网络显示活动网关。
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => {
            void reload()
            void reloadAlerts()
            void loadInitialEventsAndWebhook()
          }}
        >
          <RefreshCw size={15} className={loading ? 'spin' : ''} />
          <span>全部刷新</span>
        </button>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !dashboard ? (
        <LoadingState message="正在读取网关健康状态与活动归属…" />
      ) : dashboard ? (
        <>
          {/* Alerts */}
          <section className="card section-card">
            <div className="card-header">
              <div className="card-title-row">
                <AlertTriangle size={18} />
                <h2>未恢复告警 ({alerts?.length ?? 0})</h2>
              </div>
              <span className="badge badge-outline">
                南向订阅 (ownership_monitor): {dashboard.ownership_monitor || 'unknown'}
              </span>
            </div>
            {!alerts || alerts.length === 0 ? (
              <p className="text-muted">当前无未恢复的网关故障告警。</p>
            ) : (
              <table className="data-table compact">
                <thead>
                  <tr>
                    <th>Chassis</th>
                    <th>接口</th>
                    <th>故障开始 (fault_since)</th>
                    <th>故障原因 (fault_reason)</th>
                    <th>最近采样 (checked_at)</th>
                    <th>采样新鲜度</th>
                  </tr>
                </thead>
                <tbody>
                  {alerts.map((a) => (
                    <tr key={a.chassis}>
                      <td>
                        <code className="mono-id">{a.chassis}</code>
                      </td>
                      <td>
                        <code className="mono-id">{a.interface || '—'}</code>
                      </td>
                      <td>{formatTime(a.fault_since)}</td>
                      <td>
                        <span className="badge badge-danger">{a.fault_reason || '—'}</span>
                      </td>
                      <td className="text-muted">{formatTime(a.checked_at)}</td>
                      <td>
                        {a.stale ? (
                          <span className="badge badge-warning">采样已过期 (stale)</span>
                        ) : (
                          <span className="badge badge-success">实时</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* Gateway Probe Status */}
          <section className="card section-card">
            <div className="card-header">
              <div className="card-title-row">
                <Radio size={18} />
                <h2>候选网关探活状态 ({dashboard.gateways.length})</h2>
              </div>
            </div>
            {dashboard.gateways.length === 0 ? (
              <EmptyState title="未配置外部网关候选列表" />
            ) : (
              <div className="table-card inner">
                <table className="data-table compact">
                  <thead>
                    <tr>
                      <th>Chassis / 优先级</th>
                      <th>Physnet / 接口</th>
                      <th>接口状态 (interface_state)</th>
                      <th>上游可达性 (upstream_state)</th>
                      <th>健康结论 (health)</th>
                      <th>采样时间 / 过期标记</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dashboard.gateways.map((gw) => (
                      <tr key={gw.chassis}>
                        <td>
                          <strong>{gw.chassis}</strong>
                          <div className="text-muted">优先级: {gw.priority}</div>
                        </td>
                        <td>
                          <div>{gw.physnet}</div>
                          <code className="mono-id">{gw.interface || '—'}</code>
                        </td>
                        <td>
                          <span
                            className={`badge ${
                              gw.interface_state === 'up'
                                ? 'badge-success'
                                : gw.interface_state === 'down'
                                  ? 'badge-danger'
                                  : 'badge-neutral'
                            }`}
                          >
                            {gw.interface_state}
                          </span>
                        </td>
                        <td>
                          <span
                            className={`badge ${
                              gw.upstream_state === 'reachable'
                                ? 'badge-success'
                                : gw.upstream_state === 'unreachable'
                                  ? 'badge-danger'
                                  : 'badge-neutral'
                            }`}
                          >
                            {gw.upstream_state}
                          </span>
                          <div className="text-muted">{gw.upstream}</div>
                        </td>
                        <td>
                          <span
                            className={`badge ${
                              gw.health === 'healthy'
                                ? 'badge-success'
                                : gw.health === 'fault'
                                  ? 'badge-danger'
                                  : 'badge-neutral'
                            }`}
                          >
                            {gw.health}
                          </span>
                          {gw.probe_reason && (
                            <div className="text-muted">{gw.probe_reason}</div>
                          )}
                        </td>
                        <td>
                          <div>{formatTime(gw.checked_at)}</div>
                          {gw.stale && (
                            <span className="badge badge-warning">stale=true</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Network Active Gateway Ownership */}
          <section className="card section-card">
            <div className="card-header">
              <div className="card-title-row">
                <Network size={18} />
                <h2>各租户网络活动网关归属 ({dashboard.networks.length})</h2>
              </div>
            </div>
            {dashboard.networks.length === 0 ? (
              <p className="text-muted">当前没有已启用浮动 IP 路由器的租户网络。</p>
            ) : (
              <table className="data-table compact">
                <thead>
                  <tr>
                    <th>项目 ID</th>
                    <th>网络 ID</th>
                    <th>归属状态</th>
                    <th>当前活动节点 (active_chassis)</th>
                    <th>观测时间</th>
                  </tr>
                </thead>
                <tbody>
                  {dashboard.networks.map((n) => (
                    <tr key={n.network_id}>
                      <td>
                        <code className="mono-id">{n.project_id}</code>
                      </td>
                      <td>
                        <code className="mono-id">{n.network_id}</code>
                      </td>
                      <td>
                        <span className="badge badge-outline">{n.state}</span>
                      </td>
                      <td>
                        <code className="mono-id">{n.active_chassis || '—'}</code>
                      </td>
                      <td className="text-muted">{formatTime(n.observed_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      ) : null}

      {/* Webhook Config & Deliveries */}
      <section className="card section-card">
        <div className="card-header">
          <div className="card-title-row">
            <Bell size={18} />
            <h2>网关 Webhook 通知配置与投递记录</h2>
          </div>
          {webhook.id && (
            <code className="mono-id">Endpoint ID: {webhook.id}</code>
          )}
        </div>

        <form onSubmit={handleSaveWebhook} className="inline-form">
          <div className="field flex-1">
            <label htmlFor="webhook-url">接收地址 URL (PUT /v1/gateways/webhook)</label>
            <input
              id="webhook-url"
              type="url"
              value={webhookUrlInput}
              onChange={(e) => setWebhookUrlInput(e.target.value)}
              placeholder="https://alerts.example.com/openkvm/gateway"
              required
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={webhookSaving}>
            保存配置
          </button>
          {webhook.url && (
            <button
              type="button"
              className="btn btn-danger-outline"
              disabled={webhookSaving}
              onClick={() => void handleDeleteWebhook()}
            >
              <Trash2 size={14} />
              <span>停用通知</span>
            </button>
          )}
        </form>

        <h3 className="subsection-title">投递历史 (按事件 ID 降序)</h3>
        {deliveries.length === 0 ? (
          <p className="text-muted">暂无 Webhook 投递记录。</p>
        ) : (
          <>
            <table className="data-table compact">
              <thead>
                <tr>
                  <th>事件 ID / 类型</th>
                  <th>目标源站</th>
                  <th>状态</th>
                  <th>尝试次数</th>
                  <th>下次重试</th>
                  <th className="text-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d) => (
                  <tr key={d.event_id}>
                    <td>
                      <code className="mono-id">#{d.event_id}</code> · {d.event_type}
                    </td>
                    <td>
                      <code className="mono-id">{d.destination_origin}</code>
                    </td>
                    <td>
                      <DeliveryStateBadge state={d.state} />
                    </td>
                    <td>{d.attempts?.length ?? 0} 次</td>
                    <td className="text-muted">{formatTime(d.next_attempt_at)}</td>
                    <td className="text-right">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={() => void handleInspectDelivery(d.event_id)}
                        >
                          尝试详情
                        </button>
                        {d.state === 'failed' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-warning"
                            disabled={retryingEventId === d.event_id}
                            onClick={() => void handleRetryDelivery(d.event_id)}
                          >
                            <RotateCcw size={12} />
                            <span>人工重试</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {deliveriesHasMore && (
              <div className="load-more-row">
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={deliveriesLoading}
                  onClick={() => void handleLoadMoreDeliveries()}
                >
                  <span>
                    加载更早投递记录 (before=#{deliveries[deliveries.length - 1].event_id})
                  </span>
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
          </>
        )}
      </section>

      {/* Gateway Events */}
      <section className="card section-card">
        <div className="card-header">
          <div className="card-title-row">
            <Radio size={18} />
            <h2>网关故障与切换事件历史</h2>
          </div>
        </div>
        {events.length === 0 ? (
          <p className="text-muted">暂无网关事件记录。</p>
        ) : (
          <>
            <table className="data-table compact">
              <thead>
                <tr>
                  <th>事件 ID</th>
                  <th>观测时间 (UTC/本地)</th>
                  <th>类型 / 级别</th>
                  <th>原因</th>
                  <th>网络 / 节点切换</th>
                </tr>
              </thead>
              <tbody>
                {events.map((ev) => (
                  <tr key={ev.id}>
                    <td>
                      <code className="mono-id">#{ev.id}</code>
                    </td>
                    <td className="text-muted" title={ev.observed_at}>
                      {formatTime(ev.observed_at)}
                    </td>
                    <td>
                      <strong>{ev.type}</strong>{' '}
                      <span className="badge badge-outline">{ev.severity}</span>
                    </td>
                    <td>
                      <code className="mono-id">{ev.reason}</code>
                    </td>
                    <td>
                      {ev.network_id && (
                        <div>
                          网络: <code className="mono-id">{ev.network_id}</code>
                        </div>
                      )}
                      {(ev.from_chassis || ev.to_chassis) && (
                        <code className="mono-id">
                          {ev.from_chassis || '—'} → {ev.to_chassis || '—'}
                        </code>
                      )}
                      {!ev.network_id && ev.chassis && (
                        <code className="mono-id">{ev.chassis}</code>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {eventsHasMore && (
              <div className="load-more-row">
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  disabled={eventsLoading}
                  onClick={() => void handleLoadMoreEvents()}
                >
                  <span>加载更早事件 (before=#{events[events.length - 1].id})</span>
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
          </>
        )}
      </section>

      <Modal
        open={Boolean(selectedDelivery)}
        title={`投递详情 · 事件 #${selectedDelivery?.event_id ?? ''}`}
        onClose={() => setSelectedDelivery(null)}
        wide
      >
        {selectedDelivery && (
          <div className="stack-form">
            <div className="kv-list">
              <div className="kv-item">
                <span className="text-muted">事件类型</span>
                <span>{selectedDelivery.event_type}</span>
              </div>
              <div className="kv-item">
                <span className="text-muted">Endpoint ID</span>
                <code className="mono-id">{selectedDelivery.endpoint_id}</code>
              </div>
              <div className="kv-item">
                <span className="text-muted">状态</span>
                <DeliveryStateBadge state={selectedDelivery.state} />
              </div>
              <div className="kv-item">
                <span className="text-muted">创建时间</span>
                <span title={selectedDelivery.created_at}>
                  {formatTime(selectedDelivery.created_at)}
                </span>
              </div>
            </div>

            <h4>各次尝试记录 (attempts)</h4>
            {(selectedDelivery.attempts ?? []).length === 0 ? (
              <p className="text-muted">尚无投递尝试记录。</p>
            ) : (
              <table className="data-table compact">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>开始时间</th>
                    <th>结束时间</th>
                    <th>结果</th>
                    <th>HTTP 状态码</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedDelivery.attempts.map((a, idx) => (
                    <tr key={idx}>
                      <td>{idx + 1}</td>
                      <td title={a.started_at}>{formatTime(a.started_at)}</td>
                      <td title={a.finished_at}>{formatTime(a.finished_at)}</td>
                      <td>
                        <code className="mono-id">{a.result}</code>
                      </td>
                      <td>{a.http_status || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <div className="modal-actions-end">
              {selectedDelivery.state === 'failed' && (
                <button
                  type="button"
                  className="btn btn-warning"
                  disabled={retryingEventId === selectedDelivery.event_id}
                  onClick={() => void handleRetryDelivery(selectedDelivery.event_id)}
                >
                  <RotateCcw size={14} />
                  <span>人工追加一次重试</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setSelectedDelivery(null)}
              >
                关闭
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
