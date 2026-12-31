export function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB', 'TiB']
  let value = bytes / 1024
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx++
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[idx]}`
}

export function formatMiB(mib?: number): string {
  if (mib === undefined || mib === null || Number.isNaN(mib)) return '—'
  if (mib >= 1024) {
    const gib = mib / 1024
    return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB (${mib} MiB)`
  }
  return `${mib} MiB`
}

export function formatMiBCompact(mib?: number): string {
  if (mib === undefined || mib === null || Number.isNaN(mib)) return '—'
  if (mib >= 1024) {
    const gib = mib / 1024
    return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GiB`
  }
  return `${mib} MiB`
}

const RFC3339_FRACTION_RE =
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})\.(\d+)(Z|[+-]\d{2}:\d{2})$/i

/**
 * Parses RFC 3339 timestamps with variable fractional second precision
 * (e.g. whole seconds, PostgreSQL microsecond 6-digit, or Go nanosecond 9-digit).
 */
export function parseTimestampMs(iso?: string | null): number {
  if (!iso) return Number.NaN
  const trimmed = iso.trim()
  if (!trimmed) return Number.NaN
  const match = RFC3339_FRACTION_RE.exec(trimmed)
  const normalized = match
    ? `${match[1]}.${match[2].slice(0, 3).padEnd(3, '0')}${match[3].toUpperCase()}`
    : trimmed
  return Date.parse(normalized)
}

export function formatTime(iso?: string | null): string {
  if (!iso) return '—'
  const ms = parseTimestampMs(iso)
  if (Number.isNaN(ms)) return iso
  return new Date(ms).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function statusLabel(status: string): string {
  switch (status) {
    case 'ready':
      return '就绪 (ready)'
    case 'pending':
      return '处理中 (pending)'
    case 'error':
      return '错误 (error)'
    case 'awaiting_upload':
      return '等待上传 (awaiting_upload)'
    case 'uploading':
      return '上传中 (uploading)'
    default:
      return status
  }
}

export function powerStateLabel(powerState?: string | null): string {
  if (!powerState) return '未知'
  switch (powerState) {
    case 'running':
      return '运行中 (running)'
    case 'shut off':
      return '已关机 (shut off)'
    case 'paused':
      return '已挂起 (paused)'
    case 'pmsuspended':
      return '已休眠 (pmsuspended)'
    case 'in shutdown':
      return '关机中 (in shutdown)'
    case 'crashed':
      return '已崩溃 (crashed)'
    default:
      return powerState
  }
}

export function operationLabel(op?: string): string {
  if (!op) return '—'
  switch (op) {
    case 'create':
      return '创建 (create)'
    case 'delete':
      return '删除 (delete)'
    case 'snapshot':
      return '系统盘快照 (snapshot)'
    case 'cancel_snapshot':
      return '取消快照 (cancel_snapshot)'
    case 'attach':
      return '挂载卷 (attach)'
    case 'detach':
      return '卸载卷 (detach)'
    case 'migrate':
      return '迁移 (migrate)'
    case 'bind_floating_ip':
      return '绑定浮动 IP (bind_floating_ip)'
    case 'unbind_floating_ip':
      return '解绑浮动 IP (unbind_floating_ip)'
    case 'update_rules':
      return '更新安全组规则 (update_rules)'
    case 'update_security_groups':
      return '更新安全组绑定 (update_security_groups)'
    default:
      return op
  }
}

export function migrationStageLabel(stage?: string): string {
  switch (stage) {
    case 'queued':
      return '排队预留 (queued)'
    case 'transferring':
      return '传输中 (transferring)'
    case 'committing':
      return '提交收尾 (committing)'
    case 'succeeded':
      return '迁移成功 (succeeded)'
    case 'rolled_back':
      return '已回滚 (rolled_back)'
    default:
      return stage || '—'
  }
}
