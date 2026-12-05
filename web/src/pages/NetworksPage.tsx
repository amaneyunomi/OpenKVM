import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Network, Plus, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
import { api } from '../api/endpoints'
import { ApiError, formatApiError } from '../api/client'
import type { Resource } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { formatTime } from '../utils/format'

export function NetworksPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:networks`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: networks,
    loading,
    error,
    reload,
    setData: setNetworks,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'networks', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [mode, setMode] = useState<'default' | 'ovn' | 'nat'>('default')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (networks ?? []).some((n) => n.status === 'pending'),
    [networks],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'networks', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setNetworks(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setNetworks])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    if (!name.trim()) {
      setFormError('请输入网络名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createResource(token, projectId, 'networks', {
        name: name.trim(),
        spec: mode === 'default' ? undefined : { network_mode: mode },
      })
      pushToast({
        kind: 'info',
        title: `已提交创建网络: ${created.name}`,
        detail: created.cidr ? `分配子网: ${created.cidr}` : undefined,
      })
      setName('')
      setCreateOpen(false)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (net: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(net.id)
    try {
      await api.deleteResource(token, projectId, 'networks', net.id)
      pushToast({ kind: 'info', title: `已提交删除网络: ${net.name}` })
      const reqScope = scopeKey
      const poll = async () => {
        if (activeScopeRef.current !== reqScope) return
        try {
          await api.getResource(token, projectId, 'networks', net.id)
          window.setTimeout(() => void poll(), 1200)
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            void reload()
          }
        }
      }
      window.setTimeout(() => void poll(), 800)
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '删除网络失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (net: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(net.id)
    try {
      await api.retryResource(token, projectId, 'networks', net.id)
      pushToast({ kind: 'info', title: `已重试网络操作: ${net.name}` })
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
          <h1>项目网络</h1>
          <p className="text-muted">
            控制端配置了 OVN 北向库时默认创建跨节点 OVN 网络，也可显式指定节点本地 NAT 网络。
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
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={15} />
            <span>创建网络</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !networks ? (
        <LoadingState message="正在读取项目网络…" />
      ) : !networks || networks.length === 0 ? (
        <EmptyState
          title="该项目下暂无网络"
          description="创建网络并等待其变为 ready 后即可创建虚拟机。"
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={15} />
              <span>创建网络</span>
            </button>
          }
        />
      ) : (
        <div className="table-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>名称 / ID</th>
                <th>状态</th>
                <th>模式</th>
                <th>分配子网 (CIDR)</th>
                <th>节点副本 (network_nodes)</th>
                <th>路由器上联 IP</th>
                <th>创建时间</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {networks.map((net) => (
                <tr key={net.id}>
                  <td>
                    <div className="row-title">
                      <Network size={15} />
                      <strong>{net.name}</strong>
                    </div>
                    <code className="mono-id">{net.id}</code>
                  </td>
                  <td>
                    <ResourceStatusBadge status={net.status} operation={net.operation} />
                    {net.error && <div className="inline-error">{net.error}</div>}
                  </td>
                  <td>
                    <span className="badge badge-outline">
                      {(net.spec.network_mode || 'nat').toUpperCase()}
                    </span>
                  </td>
                  <td>
                    <code className="mono-id">{net.cidr || '—'}</code>
                  </td>
                  <td>
                    {net.network_nodes === undefined ? (
                      <code className="mono-id">{net.node_id || 'local'}</code>
                    ) : net.network_nodes.length === 0 ? (
                      <span className="text-muted">[] (待按需重建)</span>
                    ) : (
                      <code className="mono-id">{net.network_nodes.join(', ')}</code>
                    )}
                  </td>
                  <td>
                    <code className="mono-id">{net.uplink_ipv4 || '—'}</code>
                  </td>
                  <td className="text-muted">{formatTime(net.created_at)}</td>
                  <td className="text-right">
                    <div className="row-actions">
                      {net.status === 'error' && (
                        <button
                          type="button"
                          className="btn btn-xs btn-warning"
                          disabled={busyId === net.id}
                          onClick={() => void handleRetry(net)}
                        >
                          <RotateCcw size={12} />
                          <span>重试</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-outline"
                        disabled={busyId === net.id}
                        onClick={() => void handleDelete(net)}
                      >
                        <Trash2 size={12} />
                        <span>删除</span>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={createOpen} title="创建项目网络" onClose={() => setCreateOpen(false)}>
        <form onSubmit={handleCreate} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}
          <div className="field">
            <label htmlFor="net-name">网络名称</label>
            <input
              id="net-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 private"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="net-mode">网络模式 (spec.network_mode)</label>
            <select
              id="net-mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as 'default' | 'ovn' | 'nat')}
            >
              <option value="default">由控制端决定（配置 OVN 时默认 OVN）</option>
              <option value="ovn">OVN 跨宿主机逻辑网络 (ovn)</option>
              <option value="nat">节点本地 libvirt NAT 网络 (nat)</option>
            </select>
          </div>
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setCreateOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '提交中…' : '创建网络'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
