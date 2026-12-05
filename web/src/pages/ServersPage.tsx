import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  Play,
  Plus,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Server,
} from 'lucide-react'
import { api } from '../api/endpoints'
import { formatApiError, isAbortError } from '../api/client'
import { serverOwnerNode, type PowerAction, type Resource, type ServerCreateSpec } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { PowerStateBadge, ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { formatBytes, formatMiB, formatTime } from '../utils/format'

interface RuntimeEntry {
  powerState?: string | null
  loading?: boolean
  error?: string | null
  confirming?: string | null
}

const GiB = 1024 * 1024 * 1024
function minimumDiskGiB(image?: Resource) {
  if (!image || image.spec.image_format === 'iso') return 1
  return Math.max(1, Math.ceil((image.spec.virtual_size_bytes ?? image.spec.size_bytes ?? 0) / GiB))
}

export function ServersPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token, projects } = useAuth()
  const { pushToast } = useToast()
  const project = projects.find((p) => p.id === projectId)

  const scopeKey = `${token || ''}:${projectId}`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: servers,
    loading,
    error,
    reload,
    setData: setServers,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'servers', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [runtimes, setRuntimes] = useState<Record<string, RuntimeEntry>>({})
  const [busyActions, setBusyActions] = useState<Record<string, boolean>>({})
  const [createOpen, setCreateOpen] = useState(false)

  // Clear runtime cache and confirming trackers on project switch
  const powerTimersRef = useRef<number[]>([])
  useEffect(() => {
    setRuntimes({})
    setBusyActions({})
    return () => {
      for (const timer of powerTimersRef.current) {
        window.clearTimeout(timer)
      }
      powerTimersRef.current = []
    }
  }, [scopeKey])

  // Poll server list when any server is pending
  const hasPending = useMemo(
    () => (servers ?? []).some((s) => s.status === 'pending'),
    [servers],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'servers', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setServers(list)
        }
      } catch {
        // Ignore transient polling errors
      }
    }, 2000)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setServers])

  const fetchRuntimeForServer = useCallback(
    async (serverId: string, signal?: AbortSignal) => {
      if (!token || !projectId) return null
      const reqScope = scopeKey
      setRuntimes((prev) => ({
        ...prev,
        [serverId]: { ...prev[serverId], loading: true, error: null },
      }))
      try {
        const rt = await api.getServerRuntime(token, projectId, serverId, signal)
        if (signal?.aborted || activeScopeRef.current !== reqScope) return null
        setRuntimes((prev) => ({
          ...prev,
          [serverId]: {
            ...prev[serverId],
            powerState: rt.power_state,
            loading: false,
            error: null,
          },
        }))
        return rt.power_state
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || activeScopeRef.current !== reqScope) {
          return null
        }
        setRuntimes((prev) => ({
          ...prev,
          [serverId]: {
            ...prev[serverId],
            loading: false,
            error: formatApiError(err),
          },
        }))
        return null
      }
    },
    [token, projectId, scopeKey],
  )

  // Fetch initial runtime for ready servers
  const readyIdsKey = useMemo(
    () =>
      (servers ?? [])
        .filter((s) => s.status === 'ready')
        .map((s) => s.id)
        .join(','),
    [servers],
  )

  useEffect(() => {
    if (!readyIdsKey || !token || !projectId) return
    const controller = new AbortController()
    const ids = readyIdsKey.split(',').filter(Boolean)
    void Promise.all(ids.map((id) => fetchRuntimeForServer(id, controller.signal)))
    return () => controller.abort()
  }, [readyIdsKey, token, projectId, fetchRuntimeForServer])

  const handleQuickPower = async (server: Resource, action: PowerAction) => {
    if (!token || !projectId || busyActions[server.id]) return
    const reqScope = scopeKey
    setBusyActions((prev) => ({ ...prev, [server.id]: true }))
    const targetState = action === 'start' ? 'running' : 'shut off'
    try {
      await api.serverPowerAction(token, projectId, server.id, action)
      if (activeScopeRef.current !== reqScope) return

      setRuntimes((prev) => ({
        ...prev,
        [server.id]: {
          ...prev[server.id],
          confirming:
            action === 'start'
              ? '确认启动中 (running)…'
              : '等待来宾关机 (shut off)…',
        },
      }))
      pushToast({
        kind: 'info',
        title: action === 'start' ? `已发送启动指令: ${server.name}` : `已发送正常关机指令: ${server.name}`,
        detail:
          action === 'shutdown'
            ? '正常关机依赖来宾系统响应 ACPI，正在轮询运行态确认。'
            : '正在轮询运行态确认启动结果。',
      })

      // Poll runtime up to 20 attempts (every 1.2s) to confirm power state transition
      let attempts = 0
      const pollConfirm = async () => {
        if (activeScopeRef.current !== reqScope) return
        attempts++
        const observed = await fetchRuntimeForServer(server.id)
        if (activeScopeRef.current !== reqScope) return
        if (observed === targetState) {
          setRuntimes((prev) => ({
            ...prev,
            [server.id]: { ...prev[server.id], confirming: null },
          }))
          pushToast({
            kind: 'success',
            title: `${server.name} 运行态已确认: ${observed}`,
          })
          return
        }
        if (attempts >= 20) {
          setRuntimes((prev) => ({
            ...prev,
            [server.id]: { ...prev[server.id], confirming: null },
          }))
          return
        }
        const timer = window.setTimeout(() => void pollConfirm(), 1200)
        powerTimersRef.current.push(timer)
      }
      const timer = window.setTimeout(() => void pollConfirm(), 800)
      powerTimersRef.current.push(timer)
    } catch (err) {
      if (activeScopeRef.current === reqScope) {
        pushToast({
          kind: 'error',
          title: `电源操作失败: ${server.name}`,
          detail: formatApiError(err),
        })
        void fetchRuntimeForServer(server.id)
      }
    } finally {
      if (activeScopeRef.current === reqScope) {
        setBusyActions((prev) => ({ ...prev, [server.id]: false }))
      }
    }
  }

  const handleRetry = async (server: Resource) => {
    if (!token || !projectId || busyActions[server.id]) return
    setBusyActions((prev) => ({ ...prev, [server.id]: true }))
    try {
      await api.retryResource(token, projectId, 'servers', server.id)
      pushToast({ kind: 'info', title: `已重新提交任务: ${server.name}` })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '重试失败', detail: formatApiError(err) })
    } finally {
      setBusyActions((prev) => ({ ...prev, [server.id]: false }))
    }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>虚拟机列表 {project ? `· ${project.name}` : ''}</h1>
          <p className="text-muted">
            资源状态 (`status`) 与 libvirt 实时电源状态 (`runtime.power_state`) 分别展示。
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
            onClick={() => setCreateOpen(true)}
          >
            <Plus size={15} />
            <span>创建虚拟机</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !servers ? (
        <LoadingState message="正在读取项目虚拟机列表…" />
      ) : !servers || servers.length === 0 ? (
        <EmptyState
          title="该项目下暂无虚拟机"
          description="可先上传磁盘镜像或 ISO 并创建网络，然后创建第一台 KVM 虚拟机。"
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setCreateOpen(true)}
            >
              <Plus size={15} />
              <span>创建虚拟机</span>
            </button>
          }
        />
      ) : (
        <div className="table-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>名称 / ID</th>
                <th>资源状态</th>
                <th>运行态 (power_state)</th>
                <th>规格</th>
                <th>调度节点</th>
                <th>网络端口 (OVN)</th>
                <th>创建时间</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {servers.map((vm) => {
                const rt = runtimes[vm.id]
                const isReady = vm.status === 'ready'
                const busy = Boolean(busyActions[vm.id])
                return (
                  <tr key={vm.id}>
                    <td>
                      <Link
                        to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(vm.id)}`}
                        className="row-title-link"
                      >
                        <Server size={15} />
                        <span>{vm.name}</span>
                      </Link>
                      <div>
                        <code className="mono-id">{vm.id}</code>
                      </div>
                    </td>
                    <td>
                      <ResourceStatusBadge status={vm.status} operation={vm.operation} />
                      {vm.status === 'error' && vm.error && (
                        <div className="inline-error">{vm.error}</div>
                      )}
                    </td>
                    <td>
                      {isReady ? (
                        <PowerStateBadge
                          powerState={rt?.powerState}
                          loading={rt?.loading}
                          confirming={rt?.confirming}
                          error={rt?.error}
                        />
                      ) : (
                        <span className="text-muted">待资源就绪</span>
                      )}
                    </td>
                    <td>
                      <div className="spec-cell">
                        <span>{vm.spec.vcpus} vCPU</span>
                        <span>{formatMiB(vm.spec.memory_mib)}</span>
                        <span>{vm.spec.disk_gib} GiB 盘</span>
                      </div>
                    </td>
                    <td>
                      <code className="mono-id">{serverOwnerNode(vm)}</code>
                    </td>
                    <td>
                      {vm.port ? (
                        <div className="spec-cell">
                          <code className="mono-id">{vm.port.ipv4}</code>
                          <code className="mono-id text-muted">{vm.port.mac}</code>
                        </div>
                      ) : (
                        <span className="text-muted">NAT / 无固定端口</span>
                      )}
                    </td>
                    <td className="text-muted">{formatTime(vm.created_at)}</td>
                    <td className="text-right">
                      <div className="row-actions">
                        {isReady && (
                          <>
                            <button
                              type="button"
                              className="btn btn-xs btn-success-outline"
                              disabled={busy || rt?.powerState === 'running'}
                              onClick={() => void handleQuickPower(vm, 'start')}
                              title="启动虚拟机 (actions/start)"
                            >
                              <Play size={12} />
                              <span>启动</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-secondary"
                              disabled={busy || rt?.powerState === 'shut off'}
                              onClick={() => void handleQuickPower(vm, 'shutdown')}
                              title="正常关机 (actions/shutdown)"
                            >
                              <PowerOff size={12} />
                              <span>正常关机</span>
                            </button>
                          </>
                        )}
                        {vm.status === 'error' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-warning"
                            disabled={busy}
                            onClick={() => void handleRetry(vm)}
                          >
                            <RotateCcw size={12} />
                            <span>重试</span>
                          </button>
                        )}
                        <Link
                          to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(vm.id)}`}
                          className="btn btn-xs btn-secondary"
                        >
                          详情
                        </Link>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <CreateServerModal
        open={createOpen}
        projectId={projectId}
        onClose={() => setCreateOpen(false)}
        onCreated={() => {
          setCreateOpen(false)
          void reload()
        }}
      />
    </div>
  )
}

function CreateServerModal({
  open,
  projectId,
  onClose,
  onCreated,
}: {
  open: boolean
  projectId: string
  onClose: () => void
  onCreated: () => void
}) {
  const { token } = useAuth()
  const { pushToast } = useToast()

  const [images, setImages] = useState<Resource[]>([])
  const [networks, setNetworks] = useState<Resource[]>([])
  const [volumes, setVolumes] = useState<Resource[]>([])
  const [securityGroups, setSecurityGroups] = useState<Resource[]>([])
  const [depsLoading, setDepsLoading] = useState(false)

  const [name, setName] = useState('')
  const [imageId, setImageId] = useState('')
  const [networkId, setNetworkId] = useState('')
  const [vcpus, setVcpus] = useState(2)
  const [memoryMiB, setMemoryMiB] = useState(2048)
  const [diskGiB, setDiskGiB] = useState(20)
  const [selectedVolumes, setSelectedVolumes] = useState<string[]>([])
  const [selectedGroups, setSelectedGroups] = useState<string[]>([])
  const [sshPublicKey, setSshPublicKey] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  useEffect(() => {
    if (!open || !token || !projectId) return
    const controller = new AbortController()
    setDepsLoading(true)
    setFormError(null)
    Promise.all([
      api.listResources(token, projectId, 'images', controller.signal),
      api.listResources(token, projectId, 'networks', controller.signal),
      api.listResources(token, projectId, 'volumes', controller.signal),
      api.listResources(token, projectId, 'security-groups', controller.signal),
      api.listResources(token, projectId, 'servers', controller.signal),
    ])
      .then(([imgs, nets, vols, sgs, srvs]) => {
        if (controller.signal.aborted) return
        const readyImages = imgs.filter((i) => i.status === 'ready')
        const readyNetworks = nets.filter((n) => n.status === 'ready')
        const usedVols = new Set<string>()
        for (const s of srvs) {
          for (const vid of s.spec.volume_ids ?? []) usedVols.add(vid)
          if (s.change_volume_id) usedVols.add(s.change_volume_id)
        }
        const availVols = vols.filter((v) => v.status === 'ready' && !usedVols.has(v.id))
        const readySgs = sgs.filter((g) => g.status === 'ready')

        setImages(readyImages)
        setNetworks(readyNetworks)
        setVolumes(availVols)
        setSecurityGroups(readySgs)
        if (readyImages.length > 0 && !imageId) {
          setImageId(readyImages[0].id)
          const minGiB = minimumDiskGiB(readyImages[0])
          setDiskGiB((prev) => Math.max(prev, minGiB))
        }
        if (readyNetworks.length > 0 && !networkId) {
          setNetworkId(readyNetworks[0].id)
        }
      })
      .catch((err) => {
        if (!isAbortError(err)) setFormError(formatApiError(err))
      })
      .finally(() => {
        if (!controller.signal.aborted) setDepsLoading(false)
      })
    return () => controller.abort()
  }, [open, token, projectId])

  const selectedImage = images.find((i) => i.id === imageId)
  const selectedNetwork = networks.find((n) => n.id === networkId)
  const minRequiredDiskGiB = minimumDiskGiB(selectedImage)
  const isOVNNetwork = selectedNetwork?.spec.network_mode === 'ovn'

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || submitting) return
    if (!name.trim()) {
      setFormError('请输入虚拟机名称。')
      return
    }
    if (!imageId || !networkId) {
      setFormError('必须选择就绪的镜像和网络。')
      return
    }
    if (diskGiB < minRequiredDiskGiB) {
      setFormError(`系统盘容量不能小于镜像大小（至少 ${minRequiredDiskGiB} GiB）。`)
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const spec: ServerCreateSpec = {
        image_id: imageId,
        network_id: networkId,
        vcpus: Number(vcpus),
        memory_mib: Number(memoryMiB),
        disk_gib: Number(diskGiB),
      }
      if (selectedVolumes.length > 0) {
        spec.volume_ids = selectedVolumes
      }
      if (isOVNNetwork && selectedGroups.length > 0) {
        spec.security_group_ids = selectedGroups
      }
      if (sshPublicKey.trim()) {
        spec.ssh_public_key = sshPublicKey.trim()
      }
      const created = await api.createResource(
        token,
        projectId,
        'servers',
        { name: name.trim(), spec },
      )
      pushToast({
        kind: 'success',
        title: `已提交创建虚拟机: ${created.name}`,
        detail: `已分配 ID ${created.id.slice(0, 8)}，调度至节点 ${serverOwnerNode(created)}。`,
      })
      setName('')
      setSelectedVolumes([])
      setSelectedGroups([])
      setSshPublicKey('')
      onCreated()
    } catch (err) {
      setFormError(
        `${formatApiError(err)}（若请求曾超时，请先刷新虚拟机列表确认是否已创建，避免重复提交）`,
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal open={open} title="创建虚拟机" onClose={onClose} wide>
      {depsLoading ? (
        <LoadingState message="正在加载可用镜像、网络和卷…" />
      ) : (
        <form onSubmit={handleSubmit} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}

          <div className="form-grid-2">
            <div className="field">
              <label htmlFor="vm-name">虚拟机名称</label>
              <input
                id="vm-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 web-01"
                required
              />
            </div>

            <div className="field">
              <label htmlFor="vm-image">就绪镜像</label>
              <select
                id="vm-image"
                value={imageId}
                onChange={(e) => {
                  const id = e.target.value
                  setImageId(id)
                  const img = images.find((x) => x.id === id)
                  if (img?.spec.size_bytes) {
                    const minG = minimumDiskGiB(img)
                    setDiskGiB((prev) => Math.max(prev, minG))
                  }
                }}
                required
              >
                {images.length === 0 && <option value="">无就绪镜像</option>}
                {images.map((img) => (
                  <option key={img.id} value={img.id}>
                    {img.name} ({(img.spec.image_format || 'raw').toUpperCase()}, {formatBytes(img.spec.size_bytes)})
                  </option>
                ))}
              </select>
              {selectedImage?.spec.image_format === 'iso' && <p className="text-muted">将在空系统盘上安装。创建后打开虚拟机详情中的 noVNC 控制台。</p>}
            </div>

            <div className="field">
              <label htmlFor="vm-network">就绪网络</label>
              <select
                id="vm-network"
                value={networkId}
                onChange={(e) => setNetworkId(e.target.value)}
                required
              >
                {networks.length === 0 && <option value="">无就绪网络</option>}
                {networks.map((net) => (
                  <option key={net.id} value={net.id}>
                    {net.name} ({net.spec.network_mode || 'nat'} · {net.cidr || '—'})
                  </option>
                ))}
              </select>
            </div>

            <div className="field">
              <label htmlFor="vm-vcpus">vCPU (1–256)</label>
              <input
                id="vm-vcpus"
                type="number"
                min={1}
                max={256}
                value={vcpus}
                onChange={(e) => setVcpus(Number(e.target.value))}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="vm-memory">内存 MiB (128–4194304)</label>
              <input
                id="vm-memory"
                type="number"
                min={128}
                max={4194304}
                step={128}
                value={memoryMiB}
                onChange={(e) => setMemoryMiB(Number(e.target.value))}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="vm-disk">
                系统盘 GiB (至少 {minRequiredDiskGiB} GiB)
              </label>
              <input
                id="vm-disk"
                type="number"
                min={minRequiredDiskGiB}
                max={65536}
                value={diskGiB}
                onChange={(e) => setDiskGiB(Number(e.target.value))}
                required
              />
            </div>
          </div>

          <div className="field">
            <label htmlFor="vm-ssh">SSH 公钥（可选，注入 cloud-init NoCloud 种子盘）</label>
            <textarea
              id="vm-ssh"
              rows={2}
              value={sshPublicKey}
              onChange={(e) => setSshPublicKey(e.target.value)}
              placeholder="ssh-ed25519 AAAA... user@host"
            />
          </div>

          {volumes.length > 0 && (
            <div className="field">
              <label>挂载数据卷（可选，最多 24 个）</label>
              <div className="checkbox-grid">
                {volumes.map((v) => (
                  <label key={v.id} className="checkbox-pill">
                    <input
                      type="checkbox"
                      checked={selectedVolumes.includes(v.id)}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedVolumes((prev) => [...prev, v.id])
                        } else {
                          setSelectedVolumes((prev) => prev.filter((id) => id !== v.id))
                        }
                      }}
                    />
                    <span>
                      {v.name} ({v.spec.disk_gib} GiB)
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {isOVNNetwork && securityGroups.length > 0 && (
            <div className="field">
              <label>绑定安全组（OVN 网络可选）</label>
              <div className="checkbox-grid">
                {securityGroups.map((sg) => (
                  <label key={sg.id} className="checkbox-pill">
                    <input
                      type="checkbox"
                      checked={selectedGroups.includes(sg.id)}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSelectedGroups((prev) => [...prev, sg.id])
                        } else {
                          setSelectedGroups((prev) => prev.filter((id) => id !== sg.id))
                        }
                      }}
                    />
                    <span>{sg.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="modal-actions-end">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={submitting || images.length === 0 || networks.length === 0}
            >
              {submitting ? '正在提交…' : '创建虚拟机'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  )
}
