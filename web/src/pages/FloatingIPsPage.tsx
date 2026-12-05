import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Globe, Link2, Plus, RefreshCw, RotateCcw, Trash2, Unlink } from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { Resource } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { formatTime } from '../utils/format'

export function FloatingIPsPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:floating-ips`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: fips,
    loading,
    error,
    reload,
    setData: setFips,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'floating-ips', signal),
    { enabled: Boolean(token && projectId) },
  )

  const { data: servers } = useScopedQuery<Resource[]>(
    `${scopeKey}:servers`,
    (signal) => api.listResources(token!, projectId, 'servers', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [allocOpen, setAllocOpen] = useState(false)
  const [allocName, setAllocName] = useState('')
  const [bindTarget, setBindTarget] = useState<Resource | null>(null)
  const [selectedServerId, setSelectedServerId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (fips ?? []).some((f) => f.status === 'pending'),
    [fips],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'floating-ips', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setFips(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setFips])

  const bindableServers = useMemo(() => {
    const boundServerIds = new Set(
      (fips ?? []).map((f) => f.floating_ip?.server_id).filter(Boolean),
    )
    return (servers ?? []).filter(
      (s) => s.status === 'ready' && Boolean(s.port) && !boundServerIds.has(s.id),
    )
  }, [servers, fips])

  const handleAllocate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    setSubmitting(true)
    try {
      const created = await api.allocateFloatingIP(token, projectId, allocName)
      pushToast({
        kind: 'success',
        title: `已分配浮动 IP: ${created.floating_ip?.address}`,
      })
      setAllocOpen(false)
      setAllocName('')
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '分配浮动 IP 失败', detail: formatApiError(err) })
    } finally {
      setSubmitting(false)
    }
  }

  const handleBind = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !bindTarget || !selectedServerId || submitting) return
    setSubmitting(true)
    try {
      await api.bindFloatingIP(token, projectId, bindTarget.id, selectedServerId)
      pushToast({
        kind: 'info',
        title: `已提交绑定请求: ${bindTarget.floating_ip?.address}`,
      })
      setBindTarget(null)
      setSelectedServerId('')
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '绑定浮动 IP 失败', detail: formatApiError(err) })
    } finally {
      setSubmitting(false)
    }
  }

  const handleUnbind = async (fip: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(fip.id)
    try {
      await api.unbindFloatingIP(token, projectId, fip.id)
      pushToast({
        kind: 'info',
        title: `已提交解绑请求: ${fip.floating_ip?.address}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '解绑失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRelease = async (fip: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(fip.id)
    try {
      await api.releaseFloatingIP(token, projectId, fip.id)
      pushToast({
        kind: 'success',
        title: `已释放浮动 IP: ${fip.floating_ip?.address}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '释放失败', detail: formatApiError(err) })
      void reload()
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (fip: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(fip.id)
    try {
      await api.retryResource(token, projectId, 'floating-ips', fip.id)
      pushToast({ kind: 'info', title: `已重试操作: ${fip.floating_ip?.address}` })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '重试失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>浮动 IPv4 管理</h1>
          <p className="text-muted">
            分配后未绑定地址也计入项目配额；释放前必须先解绑。每台就绪 OVN 虚拟机至多绑定一个浮动 IP。
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void reload()}
            disabled={loading}
          >
            <RefreshCw size={15} className={loading ? 'spin' : ''} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setAllocOpen(true)}
          >
            <Plus size={15} />
            <span>分配浮动 IP</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !fips ? (
        <LoadingState message="正在读取项目浮动 IP…" />
      ) : !fips || fips.length === 0 ? (
        <EmptyState
          title="该项目下暂无浮动 IP"
          description="分配外部 IPv4 地址后，可将其绑定到同项目的就绪 OVN 虚拟机。"
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setAllocOpen(true)}
            >
              <Plus size={15} />
              <span>分配浮动 IP</span>
            </button>
          }
        />
      ) : (
        <div className="table-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>名称 / ID</th>
                <th>外部 IPv4</th>
                <th>状态</th>
                <th>绑定虚拟机</th>
                <th>创建时间</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {fips.map((fip) => {
                const boundId = fip.floating_ip?.server_id
                const boundServer = (servers ?? []).find((s) => s.id === boundId)
                return (
                  <tr key={fip.id}>
                    <td>
                      <div className="row-title">
                        <Globe size={15} />
                        <strong>{fip.name}</strong>
                      </div>
                      <code className="mono-id">{fip.id}</code>
                    </td>
                    <td>
                      <code className="mono-id address-pill">
                        {fip.floating_ip?.address || '—'}
                      </code>
                    </td>
                    <td>
                      <ResourceStatusBadge status={fip.status} operation={fip.operation} />
                      {fip.error && <div className="inline-error">{fip.error}</div>}
                    </td>
                    <td>
                      {boundId ? (
                        <Link
                          to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(boundId)}`}
                        >
                          {boundServer ? `${boundServer.name} (${boundServer.port?.ipv4})` : boundId}
                        </Link>
                      ) : (
                        <span className="text-muted">未绑定</span>
                      )}
                    </td>
                    <td className="text-muted">{formatTime(fip.created_at)}</td>
                    <td className="text-right">
                      <div className="row-actions">
                        {fip.status === 'ready' && !boundId && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => {
                              setBindTarget(fip)
                              setSelectedServerId(bindableServers[0]?.id ?? '')
                            }}
                          >
                            <Link2 size={12} />
                            <span>绑定 VM</span>
                          </button>
                        )}
                        {fip.status === 'ready' && boundId && (
                          <button
                            type="button"
                            className="btn btn-xs btn-secondary"
                            disabled={busyId === fip.id}
                            onClick={() => void handleUnbind(fip)}
                          >
                            <Unlink size={12} />
                            <span>解绑</span>
                          </button>
                        )}
                        {fip.status === 'error' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-warning"
                            disabled={busyId === fip.id}
                            onClick={() => void handleRetry(fip)}
                          >
                            <RotateCcw size={12} />
                            <span>重试</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-xs btn-danger-outline"
                          disabled={busyId === fip.id || fip.status === 'pending'}
                          onClick={() => void handleRelease(fip)}
                          title={boundId ? '释放前须先解绑（否则服务端返回 409）' : '释放地址'}
                        >
                          <Trash2 size={12} />
                          <span>释放</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={allocOpen} title="分配浮动 IPv4" onClose={() => setAllocOpen(false)}>
        <form onSubmit={handleAllocate} className="stack-form">
          <div className="field">
            <label htmlFor="fip-name">名称（可选）</label>
            <input
              id="fip-name"
              type="text"
              value={allocName}
              onChange={(e) => setAllocName(e.target.value)}
              placeholder="例如 web-public"
            />
          </div>
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setAllocOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '分配中…' : '分配地址'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(bindTarget)}
        title={`绑定浮动 IP: ${bindTarget?.floating_ip?.address ?? ''}`}
        onClose={() => setBindTarget(null)}
      >
        <form onSubmit={handleBind} className="stack-form">
          <div className="field">
            <label htmlFor="fip-vm-select">选择就绪 OVN 虚拟机</label>
            <select
              id="fip-vm-select"
              value={selectedServerId}
              onChange={(e) => setSelectedServerId(e.target.value)}
              required
            >
              {bindableServers.length === 0 && (
                <option value="">无可用的未绑定就绪 OVN 虚拟机</option>
              )}
              {bindableServers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.port?.ipv4})
                </option>
              ))}
            </select>
          </div>
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setBindTarget(null)}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || !selectedServerId}
            >
              {submitting ? '提交中…' : '确认绑定'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
