import { Loader2 } from 'lucide-react'
import {
  migrationStageLabel,
  operationLabel,
  powerStateLabel,
  statusLabel,
} from '../utils/format'

export function ResourceStatusBadge({
  status,
  operation,
}: {
  status: string
  operation?: string
}) {
  const cls =
    status === 'ready'
      ? 'badge badge-success'
      : status === 'pending' || status === 'uploading'
        ? 'badge badge-warning'
        : status === 'awaiting_upload'
          ? 'badge badge-info'
          : status === 'error'
            ? 'badge badge-danger'
            : 'badge badge-neutral'

  const showSpinner = status === 'pending' || status === 'uploading'

  return (
    <span className="badge-group">
      <span className={cls}>
        {showSpinner && <Loader2 size={12} className="spin" />}
        <span>{statusLabel(status)}</span>
      </span>
      {operation && status !== 'ready' && (
        <span className="badge badge-outline" title="当前或最近操作">
          {operationLabel(operation)}
        </span>
      )}
    </span>
  )
}

export function PowerStateBadge({
  powerState,
  confirming,
  loading,
  error,
}: {
  powerState?: string | null
  confirming?: string | null
  loading?: boolean
  error?: string | null
}) {
  if (loading && !powerState) {
    return (
      <span className="badge badge-neutral">
        <Loader2 size={12} className="spin" />
        <span>读取运行态…</span>
      </span>
    )
  }

  const cls =
    powerState === 'running'
      ? 'badge badge-success'
      : powerState === 'shut off'
        ? 'badge badge-neutral'
        : powerState === 'paused' || powerState === 'pmsuspended' || powerState === 'in shutdown'
          ? 'badge badge-warning'
          : powerState === 'crashed'
            ? 'badge badge-danger'
            : 'badge badge-outline'

  return (
    <span className="badge-group">
      <span className={cls}>
        <span className={`dot ${powerState === 'running' ? 'dot-live' : ''}`} />
        <span>{powerState ? powerStateLabel(powerState) : '未观测'}</span>
      </span>
      {confirming && (
        <span className="badge badge-info">
          <Loader2 size={12} className="spin" />
          <span>{confirming}</span>
        </span>
      )}
      {error && !confirming && (
        <span className="badge badge-danger" title={error}>
          运行态读取异常
        </span>
      )}
    </span>
  )
}

export function MigrationStageBadge({ stage }: { stage: string }) {
  const cls =
    stage === 'succeeded'
      ? 'badge badge-success'
      : stage === 'rolled_back'
        ? 'badge badge-danger'
        : 'badge badge-warning'
  const spinning = stage === 'queued' || stage === 'transferring' || stage === 'committing'
  return (
    <span className={cls}>
      {spinning && <Loader2 size={12} className="spin" />}
      <span>{migrationStageLabel(stage)}</span>
    </span>
  )
}

export function DeliveryStateBadge({ state }: { state: string }) {
  const cls =
    state === 'delivered'
      ? 'badge badge-success'
      : state === 'failed' || state === 'cancelled'
        ? 'badge badge-danger'
        : 'badge badge-warning'
  return <span className={cls}>{state}</span>
}
