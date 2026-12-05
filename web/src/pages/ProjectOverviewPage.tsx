import React, { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Activity, RefreshCw, Save, UserMinus, UserPlus, Users } from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError, isAbortError } from '../api/client'
import type { Quota, QuotaResponse, User } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ErrorBanner, LoadingState } from '../components/EmptyState'
import { formatMiB } from '../utils/format'

const QUOTA_LABELS: { key: keyof Quota; label: string; unit?: string }[] = [
  { key: 'servers', label: '虚拟机数量', unit: '台' },
  { key: 'vcpus', label: 'vCPU 总核数', unit: '核' },
  { key: 'memory_mib', label: '内存容量', unit: 'MiB' },
  { key: 'disk_gib', label: '逻辑磁盘总量', unit: 'GiB' },
  { key: 'networks', label: '网络数量', unit: '个' },
  { key: 'images', label: '镜像数量', unit: '个' },
  { key: 'volumes', label: '数据卷数量', unit: '个' },
  { key: 'floating_ips', label: '浮动 IP 数量', unit: '个' },
]

export function ProjectOverviewPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token, user, projects, refreshProjects } = useAuth()
  const { pushToast } = useToast()

  const project = projects.find((p) => p.id === projectId)
  const scopeKey = `${token || ''}:${projectId}:overview`

  const {
    data: quotaData,
    loading,
    error,
    reload,
    setData: setQuotaData,
  } = useScopedQuery<QuotaResponse>(
    scopeKey,
    (signal) => api.getQuota(token!, projectId, signal),
    { enabled: Boolean(token && projectId) },
  )

  const [allUsers, setAllUsers] = useState<User[]>([])
  const [editingQuota, setEditingQuota] = useState<Quota | null>(null)
  const [savingQuota, setSavingQuota] = useState(false)
  const [selectedUserId, setSelectedUserId] = useState('')
  const [memberBusy, setMemberBusy] = useState(false)

  useEffect(() => {
    if (quotaData?.limit) {
      setEditingQuota({ ...quotaData.limit })
    }
  }, [quotaData])

  useEffect(() => {
    if (!user?.admin || !token) {
      setAllUsers([])
      return
    }
    const controller = new AbortController()
    api
      .listUsers(token, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setAllUsers(list)
      })
      .catch((err) => {
        if (!isAbortError(err)) {
          // ignore
        }
      })
    return () => controller.abort()
  }, [user?.admin, token])

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !editingQuota || savingQuota) return
    setSavingQuota(true)
    try {
      const updated = await api.updateQuota(token, projectId, editingQuota)
      setQuotaData(updated)
      await refreshProjects()
      pushToast({ kind: 'success', title: '项目配额已更新' })
    } catch (err) {
      pushToast({ kind: 'error', title: '更新配额失败', detail: formatApiError(err) })
    } finally {
      setSavingQuota(false)
    }
  }

  const handleAddMember = async () => {
    if (!token || !projectId || !selectedUserId || memberBusy) return
    setMemberBusy(true)
    try {
      await api.addProjectMember(token, projectId, selectedUserId)
      await refreshProjects()
      setSelectedUserId('')
      pushToast({ kind: 'success', title: '已添加项目成员' })
    } catch (err) {
      pushToast({ kind: 'error', title: '添加成员失败', detail: formatApiError(err) })
    } finally {
      setMemberBusy(false)
    }
  }

  const handleRemoveMember = async (uid: string) => {
    if (!token || !projectId || memberBusy) return
    setMemberBusy(true)
    try {
      await api.removeProjectMember(token, projectId, uid)
      await refreshProjects()
      pushToast({ kind: 'info', title: '已移除项目成员' })
    } catch (err) {
      pushToast({ kind: 'error', title: '移除成员失败', detail: formatApiError(err) })
    } finally {
      setMemberBusy(false)
    }
  }

  const memberIds = Object.keys(project?.members || {})
  const nonMembers = allUsers.filter((u) => !project?.members?.[u.id])

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>项目概览与配额 {project ? `· ${project.name}` : ''}</h1>
          <p className="text-muted">
            配额按逻辑容量预留，包括虚拟机系统盘、独立数据卷、按 GiB 向上取整的镜像及未绑定浮动 IP。
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => void reload()}
          disabled={loading}
        >
          <RefreshCw size={15} className={loading ? 'spin' : ''} />
          <span>刷新</span>
        </button>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !quotaData ? (
        <LoadingState message="正在读取项目配额用量…" />
      ) : quotaData ? (
        <section className="card section-card">
          <div className="card-header">
            <div className="card-title-row">
              <Activity size={18} />
              <h2>配额用量 (used / limit)</h2>
            </div>
          </div>

          <div className="quota-grid">
            {QUOTA_LABELS.map(({ key, label, unit }) => {
              const used = quotaData.used[key]
              const limit = quotaData.limit[key]
              const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : used > 0 ? 100 : 0
              return (
                <div key={key} className="quota-card">
                  <div className="quota-top">
                    <span className="quota-label">{label}</span>
                    <span className="quota-numbers">
                      <strong>{used}</strong> / {limit} {unit}
                    </span>
                  </div>
                  <div className="progress-track">
                    <div
                      className={`progress-fill ${pct >= 90 ? 'progress-danger' : ''}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  {key === 'memory_mib' && (
                    <div className="quota-sub text-muted">
                      {formatMiB(used)} / {formatMiB(limit)}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </section>
      ) : null}

      {user?.admin && editingQuota && (
        <section className="card section-card">
          <div className="card-header">
            <div className="card-title-row">
              <Save size={18} />
              <h2>调整项目配额 (管理员)</h2>
            </div>
          </div>
          <form onSubmit={handleSaveQuota} className="stack-form">
            <div className="form-grid-4">
              {QUOTA_LABELS.map(({ key, label }) => (
                <div key={key} className="field">
                  <label htmlFor={`quota-${key}`}>{label}</label>
                  <input
                    id={`quota-${key}`}
                    type="number"
                    min={0}
                    value={editingQuota[key]}
                    onChange={(e) =>
                      setEditingQuota((prev) =>
                        prev ? { ...prev, [key]: Math.max(0, Number(e.target.value)) } : prev,
                      )
                    }
                    required
                  />
                </div>
              ))}
            </div>
            <div className="modal-actions-end">
              <button type="submit" className="btn btn-primary" disabled={savingQuota}>
                {savingQuota ? '保存中…' : '提交完整限额对象'}
              </button>
            </div>
          </form>
        </section>
      )}

      <section className="card section-card">
        <div className="card-header">
          <div className="card-title-row">
            <Users size={18} />
            <h2>项目成员 ({memberIds.length})</h2>
          </div>
        </div>

        {user?.admin && (
          <div className="inline-form">
            <div className="field flex-1">
              <label htmlFor="add-member-select">授予成员资格</label>
              <select
                id="add-member-select"
                value={selectedUserId}
                onChange={(e) => setSelectedUserId(e.target.value)}
                disabled={memberBusy || nonMembers.length === 0}
              >
                <option value="">
                  {nonMembers.length === 0 ? '所有用户已是成员' : '选择用户…'}
                </option>
                {nonMembers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name} {u.admin ? '(管理员)' : ''} · {u.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!selectedUserId || memberBusy}
              onClick={() => void handleAddMember()}
            >
              <UserPlus size={15} />
              <span>添加成员</span>
            </button>
          </div>
        )}

        {memberIds.length === 0 ? (
          <p className="text-muted">该项目目前没有显式成员（管理员仍可访问）。</p>
        ) : (
          <table className="data-table compact">
            <thead>
              <tr>
                <th>用户</th>
                <th>用户 ID</th>
                {user?.admin && <th className="text-right">操作</th>}
              </tr>
            </thead>
            <tbody>
              {memberIds.map((uid) => {
                const matched = allUsers.find((u) => u.id === uid)
                return (
                  <tr key={uid}>
                    <td>
                      <strong>{matched?.name || '成员用户'}</strong>
                      {matched?.disabled && (
                        <span className="badge badge-danger ml-2">已停用</span>
                      )}
                    </td>
                    <td>
                      <code className="mono-id">{uid}</code>
                    </td>
                    {user?.admin && (
                      <td className="text-right">
                        <button
                          type="button"
                          className="btn btn-xs btn-danger-outline"
                          disabled={memberBusy}
                          onClick={() => void handleRemoveMember(uid)}
                        >
                          <UserMinus size={12} />
                          <span>移除</span>
                        </button>
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}
