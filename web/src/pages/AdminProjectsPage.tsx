import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { FolderKanban, Plus, RefreshCw, Settings, Trash2 } from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { Project } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { EmptyState, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { formatMiB } from '../utils/format'

export function AdminProjectsPage() {
  const { token, user, projects, projectsLoading, refreshProjects } = useAuth()
  const { pushToast } = useToast()

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  if (!user?.admin) {
    return (
      <div className="page">
        <div className="alert-banner alert-warning" role="alert">
          <div>权限不足 (403)：仅管理员可创建或删除项目。</div>
        </div>
      </div>
    )
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || submitting) return
    if (!name.trim()) {
      setFormError('请输入项目名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createProject(token, name.trim())
      pushToast({ kind: 'success', title: `已创建项目: ${created.name}` })
      setCreateOpen(false)
      setName('')
      await refreshProjects()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (proj: Project) => {
    if (!token || busyId) return
    setBusyId(proj.id)
    try {
      await api.deleteProject(token, proj.id)
      pushToast({ kind: 'success', title: `已删除空项目: ${proj.name}` })
      await refreshProjects()
    } catch (err) {
      pushToast({ kind: 'error', title: '删除项目失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>项目管理 (管理员)</h1>
          <p className="text-muted">
            创建租户项目、删除空项目，或进入项目概览管理成员资格与配额限额。
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void refreshProjects().catch(() => undefined)}
            disabled={projectsLoading}
          >
            <RefreshCw size={15} className={projectsLoading ? 'spin' : ''} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setFormError(null)
              setCreateOpen(true)
            }}
          >
            <Plus size={15} />
            <span>新建项目</span>
          </button>
        </div>
      </div>

      {projectsLoading && projects.length === 0 ? (
        <LoadingState message="正在读取项目列表…" />
      ) : projects.length === 0 ? (
        <EmptyState title="暂无项目" />
      ) : (
        <div className="table-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>名称 / ID</th>
                <th>成员数</th>
                <th>计算配额上限</th>
                <th>存储 / 网络上限</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((proj) => (
                <tr key={proj.id}>
                  <td>
                    <div className="row-title">
                      <FolderKanban size={15} />
                      <strong>{proj.name}</strong>
                    </div>
                    <code className="mono-id">{proj.id}</code>
                  </td>
                  <td>{Object.keys(proj.members || {}).length} 人</td>
                  <td>
                    {proj.quota.servers} 台 · {proj.quota.vcpus} vCPU ·{' '}
                    {formatMiB(proj.quota.memory_mib)}
                  </td>
                  <td>
                    {proj.quota.disk_gib} GiB · {proj.quota.networks} 网络 ·{' '}
                    {proj.quota.floating_ips} 浮动 IP
                  </td>
                  <td className="text-right">
                    <div className="row-actions">
                      <Link
                        to={`/projects/${encodeURIComponent(proj.id)}/overview`}
                        className="btn btn-xs btn-secondary"
                      >
                        <Settings size={12} />
                        <span>成员与配额</span>
                      </Link>
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-outline"
                        disabled={busyId === proj.id}
                        onClick={() => void handleDelete(proj)}
                      >
                        <Trash2 size={12} />
                        <span>删除空项目</span>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={createOpen} title="新建项目" onClose={() => setCreateOpen(false)}>
        <form onSubmit={handleCreate} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}
          <div className="field">
            <label htmlFor="proj-name">项目名称</label>
            <input
              id="proj-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 team-a"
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
              {submitting ? '创建中…' : '创建项目'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
