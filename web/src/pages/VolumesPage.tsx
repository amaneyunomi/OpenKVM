import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { HardDrive, Plus, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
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

export function VolumesPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:volumes`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: volumes,
    loading,
    error,
    reload,
    setData: setVolumes,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'volumes', signal),
    { enabled: Boolean(token && projectId) },
  )

  const { data: servers } = useScopedQuery<Resource[]>(
    `${scopeKey}:servers`,
    (signal) => api.listResources(token!, projectId, 'servers', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [diskGiB, setDiskGiB] = useState(20)
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (volumes ?? []).some((v) => v.status === 'pending'),
    [volumes],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'volumes', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setVolumes(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setVolumes])

  const attachedServerMap = useMemo(() => {
    const map = new Map<string, Resource>()
    for (const s of servers ?? []) {
      for (const vid of s.spec.volume_ids ?? []) {
        map.set(vid, s)
      }
      if (s.change_volume_id) {
        map.set(s.change_volume_id, s)
      }
    }
    return map
  }, [servers])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    if (!name.trim()) {
      setFormError('请输入数据卷名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createResource(token, projectId, 'volumes', {
        name: name.trim(),
        spec: { disk_gib: Number(diskGiB) },
      })
      pushToast({ kind: 'info', title: `已提交创建数据卷: ${created.name}` })
      setName('')
      setCreateOpen(false)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (vol: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(vol.id)
    try {
      await api.deleteResource(token, projectId, 'volumes', vol.id)
      pushToast({ kind: 'info', title: `已提交删除数据卷: ${vol.name}` })
      const reqScope = scopeKey
      const poll = async () => {
        if (activeScopeRef.current !== reqScope) return
        try {
          await api.getResource(token, projectId, 'volumes', vol.id)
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
      pushToast({ kind: 'error', title: '删除数据卷失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (vol: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(vol.id)
    try {
      await api.retryResource(token, projectId, 'volumes', vol.id)
      pushToast({ kind: 'info', title: `已重试任务: ${vol.name}` })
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
          <h1>持久化数据卷</h1>
          <p className="text-muted">
            可在创建虚拟机时挂载，或在虚拟机关机状态下挂载 / 卸载。删除虚拟机后数据卷继续保留。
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
            <span>创建数据卷</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !volumes ? (
        <LoadingState message="正在读取项目数据卷…" />
      ) : !volumes || volumes.length === 0 ? (
        <EmptyState
          title="该项目下暂无数据卷"
          description="可创建 1–65536 GiB 持久块存储卷并挂载给虚拟机。"
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={15} />
              <span>创建数据卷</span>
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
                <th>容量</th>
                <th>挂载虚拟机</th>
                <th>创建时间</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {volumes.map((vol) => {
                const srv = attachedServerMap.get(vol.id)
                return (
                  <tr key={vol.id}>
                    <td>
                      <div className="row-title">
                        <HardDrive size={15} />
                        <strong>{vol.name}</strong>
                      </div>
                      <code className="mono-id">{vol.id}</code>
                    </td>
                    <td>
                      <ResourceStatusBadge status={vol.status} operation={vol.operation} />
                      {vol.error && <div className="inline-error">{vol.error}</div>}
                    </td>
                    <td>{vol.spec.disk_gib} GiB</td>
                    <td>
                      {srv ? (
                        <Link
                          to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(srv.id)}`}
                        >
                          {srv.name}
                        </Link>
                      ) : (
                        <span className="text-muted">未挂载</span>
                      )}
                    </td>
                    <td className="text-muted">{formatTime(vol.created_at)}</td>
                    <td className="text-right">
                      <div className="row-actions">
                        {vol.status === 'error' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-warning"
                            disabled={busyId === vol.id}
                            onClick={() => void handleRetry(vol)}
                          >
                            <RotateCcw size={12} />
                            <span>重试</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-xs btn-danger-outline"
                          disabled={busyId === vol.id}
                          onClick={() => void handleDelete(vol)}
                        >
                          <Trash2 size={12} />
                          <span>删除</span>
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

      <Modal open={createOpen} title="创建持久化数据卷" onClose={() => setCreateOpen(false)}>
        <form onSubmit={handleCreate} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}
          <div className="field">
            <label htmlFor="vol-name">卷名称</label>
            <input
              id="vol-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 data-disk"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="vol-size">容量 GiB (1–65536)</label>
            <input
              id="vol-size"
              type="number"
              min={1}
              max={65536}
              value={diskGiB}
              onChange={(e) => setDiskGiB(Number(e.target.value))}
              required
            />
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
              {submitting ? '提交中…' : '创建数据卷'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
