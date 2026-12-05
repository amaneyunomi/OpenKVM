import React, { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertCircle, ArrowRight, Lock, Server, User as UserIcon } from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError, isAbortError } from '../api/client'
import { useAuth } from '../contexts/AuthContext'

export function LoginPage() {
  const { token, initializing, login, sessionNotice, clearSessionNotice } = useAuth()
  const navigate = useNavigate()

  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [health, setHealth] = useState<'checking' | 'up' | 'down'>('checking')
  const didSubmitLoginRef = React.useRef(false)

  useEffect(() => {
    if (!initializing && token && !didSubmitLoginRef.current) {
      navigate('/projects', { replace: true })
    }
  }, [initializing, token, navigate])

  useEffect(() => {
    const controller = new AbortController()
    api
      .healthz(controller.signal)
      .then((res) => setHealth(res.status === 'up' ? 'up' : 'down'))
      .catch((err) => {
        if (!isAbortError(err)) setHealth('down')
      })
    return () => controller.abort()
  }, [])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting) return
    const trimmedName = name.trim()
    if (!trimmedName || !password) {
      setError('请输入用户名和密码。')
      return
    }
    setSubmitting(true)
    setError(null)
    clearSessionNotice()
    didSubmitLoginRef.current = true
    try {
      const { projects } = await login(trimmedName, password)
      if (projects.length > 0) {
        navigate(`/projects/${encodeURIComponent(projects[0].id)}/servers`, {
          replace: true,
        })
      } else {
        navigate('/projects', { replace: true })
      }
    } catch (err) {
      didSubmitLoginRef.current = false
      setError(formatApiError(err))
      setSubmitting(false)
    }
  }

  return (
    <div className="login-page">
      <div className="login-card">
        <div className="login-header">
          <div className="login-logo">
            <Server size={24} />
          </div>
          <div>
            <h1>OpenKVM 控制端</h1>
            <p className="text-muted">KVM / libvirt / OVN 虚拟化管理台</p>
          </div>
        </div>

        <div className="login-health">
          <span
            className={`dot ${
              health === 'up' ? 'dot-live' : health === 'down' ? 'dot-danger' : ''
            }`}
          />
          <span>
            控制端健康检查 (/healthz):{' '}
            {health === 'up'
              ? '正常 (up)'
              : health === 'down'
                ? '无法连接，请确认控制端或代理已启动'
                : '检查中…'}
          </span>
        </div>

        {sessionNotice && (
          <div className="alert-banner alert-warning" role="status">
            <AlertCircle size={16} />
            <div>{sessionNotice}</div>
          </div>
        )}

        {error && (
          <div className="alert-banner alert-danger" role="alert">
            <AlertCircle size={16} />
            <div>{error}</div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="stack-form">
          <div className="field">
            <label htmlFor="login-name">用户名</label>
            <div className="input-with-icon">
              <UserIcon size={16} />
              <input
                id="login-name"
                type="text"
                autoComplete="username"
                placeholder="例如 admin"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={submitting}
                autoFocus
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="login-password">密码</label>
            <div className="input-with-icon">
              <Lock size={16} />
              <input
                id="login-password"
                type="password"
                autoComplete="current-password"
                placeholder="输入登录密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={submitting}
              />
            </div>
          </div>

          <button type="submit" className="btn btn-primary btn-block" disabled={submitting}>
            <span>{submitting ? '正在登录…' : '登录管理台'}</span>
            <ArrowRight size={16} />
          </button>
        </form>

        <div className="login-footnote">
          令牌有效期 12 小时，保存在当前标签页会话中。改密或退出后旧令牌将立即失效。
        </div>
      </div>
    </div>
  )
}
