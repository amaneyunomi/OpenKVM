import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Edit3, Plus, RefreshCw, RotateCcw, Shield, Trash2 } from 'lucide-react'
import { api } from '../api/endpoints'
import { ApiError, formatApiError } from '../api/client'
import type {
  Resource,
  SecurityDirection,
  SecurityProtocol,
  SecurityRule,
} from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { formatTime } from '../utils/format'

interface EditableRule {
  direction: SecurityDirection
  protocol: SecurityProtocol
  remote_cidr: string
  port_min: string
  port_max: string
}

function toEditable(rules: SecurityRule[] = []): EditableRule[] {
  return rules.map((r) => ({
    direction: r.direction,
    protocol: r.protocol,
    remote_cidr: r.remote_cidr ?? '',
    port_min: r.port_min ? String(r.port_min) : '',
    port_max: r.port_max ? String(r.port_max) : '',
  }))
}

function serializeRules(rows: EditableRule[]): SecurityRule[] {
  return rows.map((row) => {
    const out: SecurityRule = {
      direction: row.direction,
      protocol: row.protocol,
    }
    if (row.remote_cidr.trim()) {
      out.remote_cidr = row.remote_cidr.trim()
    }
    if (row.protocol === 'tcp' || row.protocol === 'udp') {
      const pMin = row.port_min.trim() ? Number(row.port_min) : undefined
      const pMax = row.port_max.trim() ? Number(row.port_max) : undefined
      if (pMin !== undefined || pMax !== undefined) {
        if (
          pMin === undefined || pMax === undefined ||
          !Number.isInteger(pMin) || !Number.isInteger(pMax) ||
          pMin < 1 || pMax > 65535 || pMin > pMax
        ) {
          throw new Error('起止端口须同时填写或同时留空，范围为 1–65535，起始端口不能大于结束端口。')
        }
        out.port_min = pMin
        out.port_max = pMax
      }
    }
    return out
  })
}

export function SecurityGroupsPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:security-groups`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: groups,
    loading,
    error,
    reload,
    setData: setGroups,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'security-groups', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [editTarget, setEditTarget] = useState<Resource | null>(null)
  const [rulesDraft, setRulesDraft] = useState<EditableRule[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (groups ?? []).some((g) => g.status === 'pending'),
    [groups],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(
          token,
          projectId,
          'security-groups',
          controller.signal,
        )
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setGroups(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setGroups])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    if (!name.trim()) {
      setFormError('请输入安全组名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const rules = serializeRules(rulesDraft)
      const created = await api.createResource(
        token,
        projectId,
        'security-groups',
        { name: name.trim(), spec: { rules } },
      )
      pushToast({ kind: 'info', title: `已提交创建安全组: ${created.name}` })
      setCreateOpen(false)
      setName('')
      setRulesDraft([])
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleReplaceRules = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !editTarget || submitting) return
    setSubmitting(true)
    setFormError(null)
    try {
      const rules = serializeRules(rulesDraft)
      await api.replaceSecurityGroupRules(token, projectId, editTarget.id, rules)
      pushToast({ kind: 'info', title: `已提交整体替换规则: ${editTarget.name}` })
      setEditTarget(null)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (sg: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(sg.id)
    try {
      await api.deleteResource(token, projectId, 'security-groups', sg.id)
      pushToast({ kind: 'info', title: `已提交删除安全组: ${sg.name}` })
      const reqScope = scopeKey
      const poll = async () => {
        if (activeScopeRef.current !== reqScope) return
        try {
          await api.getResource(token, projectId, 'security-groups', sg.id)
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
      pushToast({ kind: 'error', title: '删除安全组失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (sg: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(sg.id)
    try {
      await api.retryResource(token, projectId, 'security-groups', sg.id)
      pushToast({ kind: 'info', title: `已重试任务: ${sg.name}` })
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
          <h1>OVN 安全组</h1>
          <p className="text-muted">
            规则放行新 IPv4 连接（已获准连接的应答流量与 ARP/DHCP 自动放行）。编辑规则将整体替换现有列表。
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
              setName('')
              setRulesDraft([
                {
                  direction: 'ingress',
                  protocol: 'tcp',
                  remote_cidr: '',
                  port_min: '22',
                  port_max: '22',
                },
              ])
              setFormError(null)
              setCreateOpen(true)
            }}
          >
            <Plus size={15} />
            <span>创建安全组</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !groups ? (
        <LoadingState message="正在读取项目安全组…" />
      ) : !groups || groups.length === 0 ? (
        <EmptyState
          title="该项目下暂无安全组"
          description="创建安全组后可绑定到 OVN 虚拟机，控制入站与出站新连接。"
        />
      ) : (
        <div className="card-stack">
          {groups.map((sg) => (
            <div key={sg.id} className="card">
              <div className="card-header">
                <div className="card-title-row">
                  <Shield size={18} />
                  <h3>{sg.name}</h3>
                  <code className="mono-id">{sg.id}</code>
                  <ResourceStatusBadge status={sg.status} operation={sg.operation} />
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    disabled={sg.status !== 'ready'}
                    onClick={() => {
                      setEditTarget(sg)
                      setRulesDraft(toEditable(sg.spec.rules ?? []))
                      setFormError(null)
                    }}
                  >
                    <Edit3 size={14} />
                    <span>编辑规则</span>
                  </button>
                  {sg.status === 'error' && (
                    <button
                      type="button"
                      className="btn btn-sm btn-warning"
                      disabled={busyId === sg.id}
                      onClick={() => void handleRetry(sg)}
                    >
                      <RotateCcw size={14} />
                      <span>重试</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-danger-outline"
                    disabled={busyId === sg.id}
                    onClick={() => void handleDelete(sg)}
                  >
                    <Trash2 size={14} />
                    <span>删除</span>
                  </button>
                </div>
              </div>

              {sg.error && <div className="inline-error">{sg.error}</div>}

              {(sg.spec.rules ?? []).length === 0 ? (
                <p className="text-muted">
                  规则列表为空（绑定空规则组将阻止除 ARP/DHCP 外的普通新连接）。创建于{' '}
                  {formatTime(sg.created_at)}
                </p>
              ) : (
                <table className="data-table compact">
                  <thead>
                    <tr>
                      <th>方向</th>
                      <th>协议</th>
                      <th>远端 CIDR</th>
                      <th>目标端口范围</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(sg.spec.rules ?? []).map((rule, idx) => (
                      <tr key={idx}>
                        <td>{rule.direction === 'ingress' ? '入站 (ingress)' : '出站 (egress)'}</td>
                        <td>
                          <code>{rule.protocol.toUpperCase()}</code>
                        </td>
                        <td>
                          <code className="mono-id">{rule.remote_cidr || '任意 IPv4'}</code>
                        </td>
                        <td>
                          {rule.port_min && rule.port_max
                            ? rule.port_min === rule.port_max
                              ? rule.port_min
                              : `${rule.port_min}–${rule.port_max}`
                            : '全部'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ))}
        </div>
      )}

      <Modal open={createOpen} title="创建安全组" onClose={() => setCreateOpen(false)} wide>
        <form onSubmit={handleCreate} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}
          <div className="field">
            <label htmlFor="sg-name">安全组名称</label>
            <input
              id="sg-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 web-tier"
              required
            />
          </div>
          <RulesEditor rows={rulesDraft} onChange={setRulesDraft} />
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setCreateOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '提交中…' : '创建安全组'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(editTarget)}
        title={`替换安全组规则: ${editTarget?.name ?? ''}`}
        onClose={() => setEditTarget(null)}
        wide
      >
        <form onSubmit={handleReplaceRules} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}
          <RulesEditor rows={rulesDraft} onChange={setRulesDraft} />
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setEditTarget(null)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '提交中…' : '保存并整体替换规则'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}

function RulesEditor({
  rows,
  onChange,
}: {
  rows: EditableRule[]
  onChange: React.Dispatch<React.SetStateAction<EditableRule[]>>
}) {
  return (
    <div className="rules-editor">
      <div className="rules-editor-header">
        <strong>放行规则 ({rows.length})</strong>
        <button
          type="button"
          className="btn btn-xs btn-secondary"
          onClick={() =>
            onChange((prev) => [
              ...prev,
              {
                direction: 'ingress',
                protocol: 'tcp',
                remote_cidr: '',
                port_min: '',
                port_max: '',
              },
            ])
          }
        >
          <Plus size={12} />
          <span>添加规则</span>
        </button>
      </div>

      {rows.length === 0 ? (
        <p className="text-muted">空列表将清空所有业务放行规则。</p>
      ) : (
        <div className="rules-rows">
          {rows.map((row, i) => {
            const portsAllowed = row.protocol === 'tcp' || row.protocol === 'udp'
            return (
              <div key={i} className="rule-row">
                <select
                  aria-label={`规则 ${i + 1} 方向`}
                  value={row.direction}
                  onChange={(e) =>
                    onChange((prev) =>
                      prev.map((r, idx) =>
                        idx === i
                          ? { ...r, direction: e.target.value as SecurityDirection }
                          : r,
                      ),
                    )
                  }
                >
                  <option value="ingress">ingress (入站)</option>
                  <option value="egress">egress (出站)</option>
                </select>
                <select
                  aria-label={`规则 ${i + 1} 协议`}
                  value={row.protocol}
                  onChange={(e) =>
                    onChange((prev) =>
                      prev.map((r, idx) =>
                        idx === i
                          ? {
                              ...r,
                              protocol: e.target.value as SecurityProtocol,
                              port_min:
                                e.target.value === 'tcp' || e.target.value === 'udp'
                                  ? r.port_min
                                  : '',
                              port_max:
                                e.target.value === 'tcp' || e.target.value === 'udp'
                                  ? r.port_max
                                  : '',
                            }
                          : r,
                      ),
                    )
                  }
                >
                  <option value="tcp">tcp</option>
                  <option value="udp">udp</option>
                  <option value="icmp">icmp</option>
                  <option value="any">any</option>
                </select>
                <input
                  type="text"
                  aria-label={`规则 ${i + 1} 远端 CIDR`}
                  placeholder="远端 CIDR (可空)"
                  value={row.remote_cidr}
                  onChange={(e) =>
                    onChange((prev) =>
                      prev.map((r, idx) =>
                        idx === i ? { ...r, remote_cidr: e.target.value } : r,
                      ),
                    )
                  }
                />
                <input
                  type="number"
                  aria-label={`规则 ${i + 1} 起始端口`}
                  placeholder="起始端口"
                  min={1}
                  max={65535}
                  disabled={!portsAllowed}
                  value={row.port_min}
                  onChange={(e) =>
                    onChange((prev) =>
                      prev.map((r, idx) =>
                        idx === i ? { ...r, port_min: e.target.value } : r,
                      ),
                    )
                  }
                />
                <input
                  type="number"
                  aria-label={`规则 ${i + 1} 结束端口`}
                  placeholder="结束端口"
                  min={1}
                  max={65535}
                  disabled={!portsAllowed}
                  value={row.port_max}
                  onChange={(e) =>
                    onChange((prev) =>
                      prev.map((r, idx) =>
                        idx === i ? { ...r, port_max: e.target.value } : r,
                      ),
                    )
                  }
                />
                <button
                  type="button"
                  className="btn btn-xs btn-danger-outline"
                  onClick={() => onChange((prev) => prev.filter((_, idx) => idx !== i))}
                >
                  移除
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
