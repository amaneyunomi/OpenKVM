import React, { useState } from 'react'
import { KeyRound, Plus, RefreshCw, Trash2, UserCheck, UserX, Users } from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { User } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'

export function AdminUsersPage() {
  const { token, user: currentUser } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:admin:users`
  const {
    data: users,
    loading,
    error,
    reload,
  } = useScopedQuery<User[]>(
    scopeKey,
    (signal) => api.listUsers(token!, signal),
    { enabled: Boolean(token && currentUser?.admin) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [isAdmin, setIsAdmin] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const [resetTarget, setResetTarget] = useState<User | null>(null)
  const [resetPassword, setResetPassword] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  if (!currentUser?.admin) {
    return (
      <div className="page">
        <div className="alert-banner alert-warning" role="alert">
          <div>权限不足 (403)：仅管理员可管理平台用户。</div>
        </div>
      </div>
    )
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || submitting) return
    if (password.length < 12) {
      setFormError('密码长度至少需要 12 字节。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createUser(token, {
        name: name.trim(),
        password,
        admin: isAdmin,
      })
      pushToast({ kind: 'success', title: `已创建用户: ${created.name}` })
      setCreateOpen(false)
      setName('')
      setPassword('')
      setIsAdmin(false)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleDisabled = async (target: User) => {
    if (!token || busyId) return
    setBusyId(target.id)
    try {
      await api.updateUser(token, target.id, { disabled: !target.disabled })
      pushToast({
        kind: 'info',
        title: !target.disabled ? `已停用账号并撤销其会话: ${target.name}` : `已启用账号: ${target.name}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '操作失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !resetTarget || submitting) return
    if (resetPassword.length < 12) {
      setFormError('新密码长度至少需要 12 字节。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      await api.updateUser(token, resetTarget.id, { password: resetPassword })
      pushToast({
        kind: 'success',
        title: `已重置用户密码: ${resetTarget.name}`,
        detail: '该用户的所有活动会话已被撤销。',
      })
      setResetTarget(null)
      setResetPassword('')
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (target: User) => {
    if (!token || busyId) return
    setBusyId(target.id)
    try {
      await api.deleteUser(token, target.id)
      pushToast({ kind: 'success', title: `已删除用户: ${target.name}` })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '删除用户失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>用户管理 (管理员)</h1>
          <p className="text-muted">
            密码长度为 12–1024 字节；修改密码或停用账号会立即撤销该用户的全部会话。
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
            onClick={() => {
              setFormError(null)
              setCreateOpen(true)
            }}
          >
            <Plus size={15} />
            <span>创建用户</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !users ? (
        <LoadingState message="正在读取用户列表…" />
      ) : !users || users.length === 0 ? (
        <EmptyState title="暂无用户" />
      ) : (
        <div className="table-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>用户名 / ID</th>
                <th>角色</th>
                <th>状态</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => {
                const isSelf = u.id === currentUser.id
                return (
                  <tr key={u.id}>
                    <td>
                      <div className="row-title">
                        <Users size={15} />
                        <strong>{u.name}</strong>
                        {isSelf && <span className="badge badge-info">当前登录</span>}
                      </div>
                      <code className="mono-id">{u.id}</code>
                    </td>
                    <td>
                      <span className={`badge ${u.admin ? 'badge-warning' : 'badge-neutral'}`}>
                        {u.admin ? '管理员 (admin)' : '普通成员'}
                      </span>
                    </td>
                    <td>
                      <span className={`badge ${u.disabled ? 'badge-danger' : 'badge-success'}`}>
                        {u.disabled ? '已停用' : '正常'}
                      </span>
                    </td>
                    <td className="text-right">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          onClick={() => {
                            setResetTarget(u)
                            setResetPassword('')
                            setFormError(null)
                          }}
                        >
                          <KeyRound size={12} />
                          <span>改密</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          disabled={busyId === u.id || isSelf}
                          onClick={() => void handleToggleDisabled(u)}
                        >
                          {u.disabled ? <UserCheck size={12} /> : <UserX size={12} />}
                          <span>{u.disabled ? '启用' : '停用'}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-danger-outline"
                          disabled={busyId === u.id || isSelf}
                          onClick={() => void handleDelete(u)}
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

      <Modal open={createOpen} title="创建新用户" onClose={() => setCreateOpen(false)}>
        <form onSubmit={handleCreate} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}
          <div className="field">
            <label htmlFor="user-name">用户名</label>
            <input
              id="user-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 alice"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="user-pw">初始密码 (至少 12 字节)</label>
            <input
              id="user-pw"
              type="password"
              minLength={12}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
          <label className="checkbox-pill">
            <input
              type="checkbox"
              checked={isAdmin}
              onChange={(e) => setIsAdmin(e.target.checked)}
            />
            <span>授予平台管理员权限 (admin)</span>
          </label>
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setCreateOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '创建中…' : '创建用户'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(resetTarget)}
        title={`重置密码: ${resetTarget?.name ?? ''}`}
        onClose={() => setResetTarget(null)}
      >
        <form onSubmit={handleResetPassword} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}
          <div className="field">
            <label htmlFor="reset-pw">新密码 (12–1024 字节)</label>
            <input
              id="reset-pw"
              type="password"
              minLength={12}
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
              required
            />
          </div>
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setResetTarget(null)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '提交中…' : '确认改密'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
