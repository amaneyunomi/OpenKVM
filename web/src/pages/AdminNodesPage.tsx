import React, { useState } from 'react'
import { Cpu, PauseCircle, PlayCircle, Plus, RefreshCw, ServerCrash, Trash2 } from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { NodeView } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { formatMiB, formatTime } from '../utils/format'

export function AdminNodesPage() {
  const { token, user } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:admin:nodes`
  const {
    data: nodes,
    loading,
    error,
    reload,
  } = useScopedQuery<NodeView[]>(
    scopeKey,
    (signal) => api.listNodes(token!, signal),
    { enabled: Boolean(token && user?.admin) },
  )

  const { data: hostInfo } = useScopedQuery<Record<string, string>>(
    `${scopeKey}:host`,
    (signal) => api.getHostInfo(token!, signal),
    { enabled: Boolean(token && user?.admin) },
  )

  const [regOpen, setRegOpen] = useState(false)
  const [name, setName] = useState('')
  const [uri, setUri] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [detailNode, setDetailNode] = useState<NodeView | null>(null)

  if (!user?.admin) {
    return (
      <div className="page">
        <div className="alert-banner alert-warning" role="alert">
          <div>权限不足 (403)：仅管理员可查看和维护计算节点。</div>
        </div>
      </div>
    )
  }

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || submitting) return
    if (!name.trim() || !uri.trim()) {
      setFormError('请输入节点名称和 libvirt URI。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const node = await api.registerNode(token, name.trim(), uri.trim())
      pushToast({ kind: 'success', title: `已注册节点: ${node.name}` })
      setRegOpen(false)
      setName('')
      setUri('')
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleEnabled = async (node: NodeView) => {
    if (!token || busyId) return
    setBusyId(node.id)
    try {
      await api.setNodeEnabled(token, node.id, !node.enabled)
      pushToast({
        kind: 'info',
        title: !node.enabled ? `已恢复调度: ${node.name}` : `已暂停调度: ${node.name}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '操作失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetire = async (node: NodeView) => {
    if (!token || busyId) return
    setBusyId(node.id)
    try {
      await api.retireNode(token, node.id)
      pushToast({ kind: 'success', title: `节点已退役并注销: ${node.name}` })
      await reload()
    } catch (err) {
      pushToast({
        kind: 'error',
        title: `退役节点失败: ${node.name}`,
        detail: formatApiError(err),
      })
      void reload()
    } finally {
      setBusyId(null)
    }
  }

  const inspectNode = async (nodeId: string) => {
    if (!token) return
    try {
      const fresh = await api.getNode(token, nodeId)
      setDetailNode(fresh)
    } catch (err) {
      pushToast({ kind: 'error', title: '读取节点详情失败', detail: formatApiError(err) })
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>计算节点管理 (管理员)</h1>
          <p className="text-muted">
            分别显示调度开关 (<code>enabled</code>)、探活状态 (<code>online</code>)、可分配资源 (<code>available</code>) 与采样时间 (<code>checked_at</code>)。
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
            <span>刷新采样</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setFormError(null)
              setRegOpen(true)
            }}
          >
            <Plus size={15} />
            <span>注册远端节点</span>
          </button>
        </div>
      </div>

      {hostInfo && (
        <section className="card section-card">
          <div className="card-header">
            <div className="card-title-row">
              <Cpu size={18} />
              <h2>控制端本地 libvirt 宿主机信息 (/v1/host)</h2>
            </div>
          </div>
          <div className="host-kv-grid">
            {Object.entries(hostInfo).map(([k, v]) => (
              <div key={k} className="host-kv">
                <span className="text-muted">{k}</span>
                <code className="mono-id">{v}</code>
              </div>
            ))}
          </div>
        </section>
      )}

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !nodes ? (
        <LoadingState message="正在探测所有节点容量与 OVN chassis…" />
      ) : !nodes || nodes.length === 0 ? (
        <EmptyState title="暂无注册节点" />
      ) : (
        <div className="table-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>节点 / URI</th>
                <th>调度 (enabled)</th>
                <th>连通 (online)</th>
                <th>可分配 (available)</th>
                <th>已预留 / 总计</th>
                <th>共享磁盘可用</th>
                <th>OVN Chassis</th>
                <th>采样时间</th>
                <th className="text-right">维护操作</th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((node) => (
                <tr key={node.id}>
                  <td>
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() => void inspectNode(node.id)}
                    >
                      <strong>{node.name}</strong>
                    </button>
                    <div>
                      <code className="mono-id">{node.id}</code>
                    </div>
                    <div>
                      <code className="mono-id text-muted">{node.uri}</code>
                    </div>
                  </td>
                  <td>
                    <span className={`badge ${node.enabled ? 'badge-success' : 'badge-warning'}`}>
                      {node.enabled ? '允许调度' : '已暂停调度'}
                    </span>
                  </td>
                  <td>
                    <span className={`badge ${node.online ? 'badge-success' : 'badge-danger'}`}>
                      {node.online ? '在线 (online)' : '离线 (offline)'}
                    </span>
                  </td>
                  <td>
                    <div>{node.available.vcpus} vCPU</div>
                    <div>{formatMiB(node.available.memory_mib)}</div>
                  </td>
                  <td>
                    <div className="text-muted">
                      预留: {node.reserved.vcpus}C / {formatMiB(node.reserved.memory_mib)}
                    </div>
                    <div>
                      总计: {node.total.vcpus}C / {formatMiB(node.total.memory_mib)}
                    </div>
                  </td>
                  <td>{node.shared_disk_available_gib} GiB</td>
                  <td>
                    <code className="mono-id">{node.ovn_chassis || '—'}</code>
                  </td>
                  <td className="text-muted">{formatTime(node.checked_at)}</td>
                  <td className="text-right">
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        disabled={busyId === node.id}
                        onClick={() => void handleToggleEnabled(node)}
                      >
                        {node.enabled ? <PauseCircle size={12} /> : <PlayCircle size={12} />}
                        <span>{node.enabled ? '暂停调度' : '恢复调度'}</span>
                      </button>
                      {node.id !== 'local' && (
                        <button
                          type="button"
                          className="btn btn-xs btn-danger-outline"
                          disabled={busyId === node.id}
                          onClick={() => void handleRetire(node)}
                          title="需先暂停调度并迁走节点上的所有虚拟机"
                        >
                          <Trash2 size={12} />
                          <span>退役</span>
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={regOpen} title="注册远端 KVM 节点" onClose={() => setRegOpen(false)}>
        <form onSubmit={handleRegister} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <ServerCrash size={16} />
              <div>{formError}</div>
            </div>
          )}
          <div className="field">
            <label htmlFor="node-name">节点名称</label>
            <input
              id="node-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 compute-b"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="node-uri">libvirt SSH URI</label>
            <input
              id="node-uri"
              type="text"
              value={uri}
              onChange={(e) => setUri(e.target.value)}
              placeholder="qemu+ssh://operator@compute-b/system"
              required
            />
          </div>
          <p className="text-muted">
            注册时控制端会校验宿主机 UUID、x86-64 KVM 能力与共享存储目录可达性；探测未通过将返回 422。
          </p>
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setRegOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? '正在探测注册…' : '注册节点'}
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={Boolean(detailNode)}
        title={`节点详情: ${detailNode?.name ?? ''}`}
        onClose={() => setDetailNode(null)}
      >
        {detailNode && (
          <div className="kv-list">
            <div className="kv-item">
              <span className="text-muted">ID</span>
              <code className="mono-id">{detailNode.id}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">URI</span>
              <code className="mono-id">{detailNode.uri}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">Host UUID</span>
              <code className="mono-id">{detailNode.host_uuid || '—'}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">OVN Chassis</span>
              <code className="mono-id">{detailNode.ovn_chassis || '—'}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">最近探测时间</span>
              <span>{formatTime(detailNode.checked_at)}</span>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
