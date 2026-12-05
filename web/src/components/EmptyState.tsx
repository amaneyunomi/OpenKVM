import React from 'react'
import { AlertTriangle, Inbox, Loader2, ShieldAlert } from 'lucide-react'
import { ApiError, formatApiError } from '../api/client'

export function LoadingState({ message = '加载中…' }: { message?: string }) {
  return (
    <div className="state-box">
      <Loader2 size={24} className="spin text-muted" />
      <p>{message}</p>
    </div>
  )
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string
  description?: string
  action?: React.ReactNode
}) {
  return (
    <div className="state-box">
      <Inbox size={28} className="text-muted" />
      <h4>{title}</h4>
      {description && <p className="text-muted">{description}</p>}
      {action && <div className="state-action">{action}</div>}
    </div>
  )
}

export function ErrorBanner({
  error,
  onRetry,
}: {
  error: unknown
  onRetry?: () => void
}) {
  if (!error) return null
  const isForbidden = error instanceof ApiError && error.status === 403
  return (
    <div className={`alert-banner ${isForbidden ? 'alert-warning' : 'alert-danger'}`} role="alert">
      <div className="alert-icon">
        {isForbidden ? <ShieldAlert size={18} /> : <AlertTriangle size={18} />}
      </div>
      <div className="alert-content">
        <strong>{isForbidden ? '权限不足 (403)' : '请求失败'}</strong>
        <div>{formatApiError(error)}</div>
      </div>
      {onRetry && (
        <button type="button" className="btn btn-sm btn-secondary" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  )
}
