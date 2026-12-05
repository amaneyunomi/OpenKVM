import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { KeyRound, ShieldCheck } from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { formatTime } from '../utils/format'

export function AccountPage() {
  const { token, user, expiresAt, invalidateSession } = useAuth()
  const { pushToast } = useToast()
  const navigate = useNavigate()

  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !user || submitting) return
    if (newPassword.length < 12 || newPassword.length > 1024) {
      setError('新密码长度必须为 12 到 1024 字节。')
      return
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的密码不一致。')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await api.updateUser(token, user.id, { password: newPassword })
      pushToast({
        kind: 'success',
        title: '密码修改成功',
        detail: '当前会话已被撤销，请使用新密码重新登录。',
      })
      invalidateSession('密码已修改，旧会话已撤销，请使用新密码重新登录。')
      navigate('/login', { replace: true })
    } catch (err) {
      setError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>账号与会话安全</h1>
          <p className="text-muted">查看当前登录身份、令牌有效期，或修改个人登录密码。</p>
        </div>
      </div>

      <div className="detail-grid-2">
        <section className="card">
          <div className="card-header">
            <div className="card-title-row">
              <ShieldCheck size={18} />
              <h2>当前会话信息 (/v1/me)</h2>
            </div>
          </div>
          <div className="kv-list">
            <div className="kv-item">
              <span className="text-muted">用户名</span>
              <strong>{user?.name}</strong>
            </div>
            <div className="kv-item">
              <span className="text-muted">用户 ID</span>
              <code className="mono-id">{user?.id}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">角色</span>
              <span>{user?.admin ? '平台管理员 (admin)' : '项目成员'}</span>
            </div>
            <div className="kv-item">
              <span className="text-muted">令牌过期时间</span>
              <span>{formatTime(expiresAt)}</span>
            </div>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <div className="card-title-row">
              <KeyRound size={18} />
              <h2>修改登录密码</h2>
            </div>
          </div>
          <form onSubmit={handleChangePassword} className="stack-form">
            {error && (
              <div className="alert-banner alert-danger" role="alert">
                <div>{error}</div>
              </div>
            )}
            <div className="field">
              <label htmlFor="self-pw">新密码 (12–1024 字节)</label>
              <input
                id="self-pw"
                type="password"
                minLength={12}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="self-pw-confirm">确认新密码</label>
              <input
                id="self-pw-confirm"
                type="password"
                minLength={12}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </div>
            <p className="text-muted">
              修改密码成功后，服务端会撤销当前用户的所有有效令牌，您需要重新登录。
            </p>
            <div className="modal-actions-end">
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? '提交中…' : '更新密码'}
              </button>
            </div>
          </form>
        </section>
      </div>
    </div>
  )
}
