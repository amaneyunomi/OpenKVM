import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  ArrowLeft,
  ArrowRightLeft,
  Camera,
  Cpu,
  HardDrive,
  Network,
  Pause,
  Play,
  Power,
  PowerOff,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Shield,
  Trash2,
  Unplug,
} from 'lucide-react'
import { api } from '../api/endpoints'
import { ApiError, formatApiError, isAbortError } from '../api/client'
import {
  serverOwnerNode,
  type MigrationMode,
  type NodeView,
  type PowerAction,
  type Resource,
} from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import {
  MigrationStageBadge,
  PowerStateBadge,
  ResourceStatusBadge,
} from '../components/Badges'
import { ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { GraphicalConsole } from '../components/GraphicalConsole'
import { diskFormats, type DiskFormat } from '../api/types'
import {
  formatBytes,
  formatMiB,
  formatTime,
  operationLabel,
} from '../utils/format'

const MIGRATION_STEPS = ['queued', 'transferring', 'committing'] as const

export function ServerDetailPage() {
  const { projectId = '', serverId = '' } = useParams<{
    projectId: string
    serverId: string
  }>()
  const { token, user } = useAuth()
  const { pushToast } = useToast()
  const navigate = useNavigate()

  const scopeKey = `${token || ''}:${projectId}:${serverId}`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: server,
    loading,
    error,
    reload,
    setData: setServer,
  } = useScopedQuery<Resource>(
    scopeKey,
    (signal) => api.getResource(token!, projectId, 'servers', serverId, signal),
    { enabled: Boolean(token && projectId && serverId) },
  )

  const [powerState, setPowerState] = useState<string | null>(null)
  const [runtimeLoading, setRuntimeLoading] = useState(false)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [runtimeCheckedAt, setRuntimeCheckedAt] = useState<string | null>(null)
  const [powerConfirming, setPowerConfirming] = useState<{
    action: PowerAction
    targetState: string
    label: string
  } | null>(null)
  const [powerBusy, setPowerBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmStopOpen, setConfirmStopOpen] = useState(false)
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)

  // Auxiliary project resources for cross-referencing names, volumes, SGs, floating IPs
  const [volumes, setVolumes] = useState<Resource[]>([])
  const [securityGroups, setSecurityGroups] = useState<Resource[]>([])
  const [floatingIPs, setFloatingIPs] = useState<Resource[]>([])
  const [network, setNetwork] = useState<Resource | null>(null)
  const [image, setImage] = useState<Resource | null>(null)
  const [nodes, setNodes] = useState<NodeView[]>([])

  // Snapshot tracking
  const [snapshotModalOpen, setSnapshotModalOpen] = useState(false)
  const [snapshotName, setSnapshotName] = useState('')
  const [snapshotFormat, setSnapshotFormat] = useState<DiskFormat>('raw')
  const [consoleScope, setConsoleScope] = useState('')
  const [trackedSnapshot, setTrackedSnapshot] = useState<Resource | null>(null)

  // Volume attach modal
  const [attachVolumeId, setAttachVolumeId] = useState('')
  const [volumeBusy, setVolumeBusy] = useState(false)

  // Security group replacement modal
  const [sgModalOpen, setSgModalOpen] = useState(false)
  const [sgSelection, setSgSelection] = useState<string[]>([])
  const [sgBusy, setSgBusy] = useState(false)

  // Migration state
  const [migTargetNodeId, setMigTargetNodeId] = useState('')
  const [migMode, setMigMode] = useState<MigrationMode>('live')
  const [migBusy, setMigBusy] = useState(false)
  const notifiedMigrationRef = useRef<string | null>(null)

  // Reset local state immediately when switching project or VM
  useEffect(() => {
    setPowerState(null)
    setRuntimeError(null)
    setRuntimeCheckedAt(null)
    setPowerConfirming(null)
    setPowerBusy(false)
    setDeleting(false)
    setTrackedSnapshot(null)
    setVolumes([])
    setSecurityGroups([])
    setFloatingIPs([])
    setNetwork(null)
    setImage(null)
    setNodes([])
    notifiedMigrationRef.current = null
  }, [scopeKey])

  const loadAuxData = useCallback(
    async (srv: Resource, signal?: AbortSignal) => {
      if (!token || !projectId) return
      const reqScope = scopeKey
      try {
        const [vols, sgs, fips, net, img] = await Promise.all([
          api.listResources(token, projectId, 'volumes', signal),
          api.listResources(token, projectId, 'security-groups', signal),
          api.listResources(token, projectId, 'floating-ips', signal),
          srv.spec.network_id
            ? api
                .getResource(token, projectId, 'networks', srv.spec.network_id, signal)
                .catch(() => null)
            : Promise.resolve(null),
          srv.spec.image_id
            ? api
                .getResource(token, projectId, 'images', srv.spec.image_id, signal)
                .catch(() => null)
            : Promise.resolve(null),
        ])
        if (signal?.aborted || activeScopeRef.current !== reqScope) return
        setVolumes(vols)
        setSecurityGroups(sgs)
        setFloatingIPs(fips)
        setNetwork(net)
        setImage(img)
        if (user?.admin) {
          const nodeList = await api.listNodes(token, signal).catch(() => [])
          if (!signal?.aborted && activeScopeRef.current === reqScope) {
            setNodes(nodeList)
          }
        }
      } catch (err) {
        if (!isAbortError(err)) {
          // Non-fatal auxiliary metadata load failure
        }
      }
    },
    [token, projectId, scopeKey, user?.admin],
  )

  useEffect(() => {
    if (!server) return
    const controller = new AbortController()
    void loadAuxData(server, controller.signal)
    return () => controller.abort()
  }, [server?.id, server?.status, loadAuxData])

  const fetchRuntime = useCallback(
    async (signal?: AbortSignal) => {
      if (!token || !projectId || !serverId) return null
      const reqScope = scopeKey
      setRuntimeLoading(true)
      setRuntimeError(null)
      try {
        const rt = await api.getServerRuntime(token, projectId, serverId, signal)
        if (signal?.aborted || activeScopeRef.current !== reqScope) return null
        setPowerState(rt.power_state)
        setRuntimeCheckedAt(new Date().toISOString())
        return rt.power_state
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || activeScopeRef.current !== reqScope) {
          return null
        }
        setRuntimeError(formatApiError(err))
        return null
      } finally {
        if (!signal?.aborted && activeScopeRef.current === reqScope) {
          setRuntimeLoading(false)
        }
      }
    },
    [token, projectId, serverId, scopeKey],
  )

  // Initial runtime fetch when VM is ready
  useEffect(() => {
    if (server?.status !== 'ready') return
    const controller = new AbortController()
    void fetchRuntime(controller.signal)
    return () => controller.abort()
  }, [server?.status, server?.id, fetchRuntime])

  // Poll server detail while pending (create, attach/detach, security groups, migrate, delete)
  useEffect(() => {
    if (!token || !projectId || !serverId) return
    if (!deleting && server?.status !== 'pending') return
    const reqScope = scopeKey
    const controller = new AbortController()
    let backoffMs = 1500
    let timer = 0

    const tick = async () => {
      try {
        const fresh = await api.getResource(
          token,
          projectId,
          'servers',
          serverId,
          controller.signal,
        )
        if (controller.signal.aborted || activeScopeRef.current !== reqScope) return
        setServer(fresh)
        backoffMs = 1500

        if (fresh.status !== 'pending' && !deleting) {
          // Operation finished: refresh auxiliary data & runtime
          void loadAuxData(fresh, controller.signal)
          if (fresh.status === 'ready') {
            void fetchRuntime(controller.signal)
          }
          // Notify once if migration just finished
          if (
            fresh.migration &&
            (fresh.migration.stage === 'succeeded' ||
              fresh.migration.stage === 'rolled_back') &&
            notifiedMigrationRef.current !== fresh.migration.id
          ) {
            notifiedMigrationRef.current = fresh.migration.id
            if (fresh.migration.stage === 'succeeded') {
              pushToast({
                kind: 'success',
                title: `迁移完成: ${fresh.name}`,
                detail: `当前宿主机已切换至 ${serverOwnerNode(fresh)}`,
              })
            } else {
              pushToast({
                kind: 'warning',
                title: `迁移已回滚: ${fresh.name}`,
                detail: fresh.migration.message || `保留在源节点 ${serverOwnerNode(fresh)}`,
              })
            }
          }
          return
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || activeScopeRef.current !== reqScope) {
          return
        }
        if (err instanceof ApiError && err.status === 404) {
          if (deleting) {
            pushToast({
              kind: 'success',
              title: '虚拟机已删除 (404 确认)',
            })
            navigate(`/projects/${encodeURIComponent(projectId)}/servers`, {
              replace: true,
            })
            return
          }
          setServer(null)
          return
        }
        if (err instanceof ApiError && err.status === 503) {
          backoffMs = Math.min(8000, backoffMs * 2)
        }
      }
      if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
        timer = window.setTimeout(() => void tick(), backoffMs)
      }
    }

    timer = window.setTimeout(() => void tick(), backoffMs)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [
    deleting,
    server?.status,
    token,
    projectId,
    serverId,
    scopeKey,
    setServer,
    loadAuxData,
    fetchRuntime,
    pushToast,
    navigate,
  ])

  // Record existing finished migration on first load so reload doesn't falsely re-toast old attempts
  useEffect(() => {
    if (
      server?.migration &&
      (server.migration.stage === 'succeeded' ||
        server.migration.stage === 'rolled_back') &&
      server.status !== 'pending' &&
      !notifiedMigrationRef.current
    ) {
      notifiedMigrationRef.current = server.migration.id
    }
  }, [server])

  // Poll runtime during active power confirmation (start / shutdown / stop / reboot / suspend / resume)
  useEffect(() => {
    if (!powerConfirming || !token || !projectId || !serverId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    let attempts = 0
    let timer = 0

    const poll = async () => {
      attempts++
      const observed = await fetchRuntime(controller.signal)
      if (controller.signal.aborted || activeScopeRef.current !== reqScope) return
      if (observed === powerConfirming.targetState) {
        const confirmedLabel = powerConfirming.label
        setPowerConfirming(null)
        pushToast({
          kind: 'success',
          title: `${confirmedLabel}已确认`,
          detail: `当前运行态 power_state = ${observed}`,
        })
        return
      }
      if (attempts >= 25) {
        setPowerConfirming(null)
        pushToast({
          kind: 'warning',
          title: `等待 ${powerConfirming.label} 超时`,
          detail: `最近观测到的 power_state 为 ${observed ?? '未知'}，可手动刷新运行态继续观察。`,
        })
        return
      }
      timer = window.setTimeout(() => void poll(), 1200)
    }

    timer = window.setTimeout(() => void poll(), 800)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [powerConfirming, token, projectId, serverId, scopeKey, fetchRuntime, pushToast])

  // Poll tracked snapshot image ID until ready / error / 404
  useEffect(() => {
    if (!trackedSnapshot || trackedSnapshot.status !== 'pending' || !token || !projectId) {
      return
    }
    const reqScope = scopeKey
    const snapId = trackedSnapshot.id
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const img = await api.getResource(token, projectId, 'images', snapId, controller.signal)
        if (controller.signal.aborted || activeScopeRef.current !== reqScope) return
        setTrackedSnapshot(img)
        if (img.status === 'ready') {
          pushToast({
            kind: 'success',
            title: `系统盘快照已就绪: ${img.name}`,
            detail: img.sha256 ? `SHA-256: ${img.sha256.slice(0, 16)}…` : undefined,
          })
        } else if (img.status === 'error') {
          pushToast({
            kind: 'error',
            title: `快照失败: ${img.name}`,
            detail: img.error,
          })
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          setTrackedSnapshot(null)
          pushToast({ kind: 'info', title: '快照任务已取消并清理' })
        }
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [trackedSnapshot, token, projectId, scopeKey, pushToast])

  const handlePowerAction = async (action: PowerAction) => {
    if (!token || !projectId || !server || powerBusy) return
    setPowerBusy(true)
    const targetMap: Record<PowerAction, { targetState: string; label: string }> = {
      start: { targetState: 'running', label: '启动' },
      shutdown: { targetState: 'shut off', label: '正常关机' },
      stop: { targetState: 'shut off', label: '强制断电' },
      reboot: { targetState: 'running', label: '重启' },
      suspend: { targetState: 'paused', label: '挂起' },
      resume: { targetState: 'running', label: '恢复' },
    }
    const meta = targetMap[action]
    try {
      await api.serverPowerAction(token, projectId, server.id, action)
      setPowerConfirming({
        action,
        targetState: meta.targetState,
        label: meta.label,
      })
      pushToast({
        kind: 'info',
        title: `已提交${meta.label}请求 (202)`,
        detail:
          action === 'shutdown'
            ? '正常关机依赖来宾响应 ACPI，等待期间保留最近一次观测到的运行态。'
            : `正在通过 /runtime 确认状态变为 ${meta.targetState}。`,
      })
    } catch (err) {
      pushToast({
        kind: 'error',
        title: `${meta.label}失败`,
        detail: formatApiError(err),
      })
      void fetchRuntime()
      void reload()
    } finally {
      setPowerBusy(false)
    }
  }

  const handleRetry = async () => {
    if (!token || !projectId || !server || powerBusy) return
    setPowerBusy(true)
    try {
      await api.retryResource(token, projectId, 'servers', server.id)
      pushToast({ kind: 'info', title: '已重新调度失败操作' })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '重试失败', detail: formatApiError(err) })
    } finally {
      setPowerBusy(false)
    }
  }

  const handleDelete = async () => {
    if (!token || !projectId || !server || deleting) return
    setDeleting(true)
    setConfirmDeleteOpen(false)
    try {
      const res = await api.deleteResource(token, projectId, 'servers', server.id)
      setServer(res)
      pushToast({
        kind: 'info',
        title: `已提交删除虚拟机: ${server.name}`,
        detail: '正在轮询详情直至返回 404 确认清理完成。',
      })
    } catch (err) {
      setDeleting(false)
      pushToast({
        kind: 'error',
        title: '无法删除虚拟机',
        detail: formatApiError(err),
      })
      void reload()
    }
  }

  const handleAttachVolume = async () => {
    if (!token || !projectId || !server || !attachVolumeId || volumeBusy) return
    setVolumeBusy(true)
    try {
      const updated = await api.attachVolume(token, projectId, server.id, attachVolumeId)
      setServer(updated)
      setAttachVolumeId('')
      pushToast({ kind: 'info', title: '已提交挂载数据卷请求' })
    } catch (err) {
      pushToast({ kind: 'error', title: '挂载卷失败', detail: formatApiError(err) })
    } finally {
      setVolumeBusy(false)
    }
  }

  const handleDetachVolume = async (volumeId: string) => {
    if (!token || !projectId || !server || volumeBusy) return
    setVolumeBusy(true)
    try {
      const updated = await api.detachVolume(token, projectId, server.id, volumeId)
      setServer(updated)
      pushToast({ kind: 'info', title: '已提交卸载数据卷请求' })
    } catch (err) {
      pushToast({ kind: 'error', title: '卸载卷失败', detail: formatApiError(err) })
    } finally {
      setVolumeBusy(false)
    }
  }

  const handleCreateSnapshot = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !server || !snapshotName.trim()) return
    try {
      const img = await api.createSnapshot(token, projectId, server.id, snapshotName.trim(), snapshotFormat)
      setTrackedSnapshot(img)
      setSnapshotModalOpen(false)
      setSnapshotName('')
      pushToast({
        kind: 'info',
        title: `已提交系统盘快照: ${img.name}`,
        detail: `新镜像 ID: ${img.id}`,
      })
    } catch (err) {
      pushToast({ kind: 'error', title: '创建快照失败', detail: formatApiError(err) })
    }
  }

  const handleCancelSnapshot = async () => {
    if (!token || !projectId || !trackedSnapshot) return
    try {
      const updated = await api.deleteResource(token, projectId, 'images', trackedSnapshot.id)
      setTrackedSnapshot(updated)
      pushToast({ kind: 'info', title: '已发送取消快照请求 (cancel_snapshot)' })
    } catch (err) {
      pushToast({ kind: 'error', title: '取消快照失败', detail: formatApiError(err) })
    }
  }

  const handleSaveSecurityGroups = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !server || sgBusy) return
    setSgBusy(true)
    try {
      const updated = await api.replaceServerSecurityGroups(
        token,
        projectId,
        server.id,
        sgSelection,
      )
      setServer(updated)
      setSgModalOpen(false)
      pushToast({ kind: 'info', title: '已提交安全组列表替换' })
    } catch (err) {
      pushToast({ kind: 'error', title: '更新安全组失败', detail: formatApiError(err) })
    } finally {
      setSgBusy(false)
    }
  }

  const handleMigrate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !server || migBusy) return
    if (!migTargetNodeId.trim()) {
      pushToast({ kind: 'error', title: '请指定目标节点 ID' })
      return
    }
    setMigBusy(true)
    try {
      const updated = await api.migrateServer(
        token,
        projectId,
        server.id,
        migTargetNodeId.trim(),
        migMode,
      )
      setServer(updated)
      pushToast({
        kind: 'info',
        title: `已受理${migMode === 'live' ? '热迁移' : '冷迁移'}`,
        detail: updated.migration ? `迁移任务 ID: ${updated.migration.id}` : undefined,
      })
    } catch (err) {
      pushToast({ kind: 'error', title: '迁移请求被拒绝', detail: formatApiError(err) })
      void reload()
    } finally {
      setMigBusy(false)
    }
  }

  const attachedVolumeIds = server?.spec.volume_ids ?? []
  const availableVolumes = useMemo(
    () =>
      volumes.filter(
        (v) => v.status === 'ready' && !attachedVolumeIds.includes(v.id),
      ),
    [volumes, attachedVolumeIds],
  )
  const boundFloatingIP = useMemo(
    () => floatingIPs.find((f) => f.floating_ip?.server_id === server?.id),
    [floatingIPs, server?.id],
  )
  const candidateNodes = useMemo(
    () =>
      nodes.filter((n) => server && n.id !== serverOwnerNode(server)),
    [nodes, server],
  )

  if (loading && !server) {
    return <LoadingState message="正在加载虚拟机详情…" />
  }

  if (error && !server) {
    return (
      <div className="page">
        <Link to={`/projects/${encodeURIComponent(projectId)}/servers`} className="back-link">
          <ArrowLeft size={15} />
          <span>返回虚拟机列表</span>
        </Link>
        <ErrorBanner error={error} onRetry={() => void reload()} />
      </div>
    )
  }

  if (!server) return null

  const isReady = server.status === 'ready'
  const isShutOff = powerState === 'shut off'
  const isRunning = powerState === 'running'
  const isPaused = powerState === 'paused' || powerState === 'pmsuspended'

  return (
    <div className="page">
      <div className="breadcrumb-row">
        <Link to={`/projects/${encodeURIComponent(projectId)}/servers`} className="back-link">
          <ArrowLeft size={15} />
          <span>返回虚拟机列表</span>
        </Link>
      </div>

      <div className="page-header">
        <div>
          <div className="title-with-badges">
            <h1>{server.name}</h1>
            <ResourceStatusBadge status={server.status} operation={server.operation} />
            {isReady && (
              <PowerStateBadge
                powerState={powerState}
                loading={runtimeLoading}
                confirming={
                  powerConfirming
                    ? `${powerConfirming.label}确认中 (${powerConfirming.targetState})`
                    : null
                }
                error={runtimeError}
              />
            )}
          </div>
          <div className="subtitle-meta">
            <span>
              ID: <code className="mono-id">{server.id}</code>
            </span>
            <span>
              宿主机: <code className="mono-id">{serverOwnerNode(server)}</code>
            </span>
            {runtimeCheckedAt && (
              <span className="text-muted">运行态最近刷新: {formatTime(runtimeCheckedAt)}</span>
            )}
          </div>
        </div>

        <div className="page-actions">
          <button type="button" className="btn btn-secondary" disabled={!isReady || !isRunning}
            onClick={() => setConsoleScope(scopeKey)}>打开 noVNC 控制台</button>
          {consoleScope === scopeKey && token && <GraphicalConsole token={token} projectId={projectId}
            serverId={serverId} onClose={() => setConsoleScope('')} />}
          {isReady && isShutOff && <button type="button" className="btn btn-secondary"
            onClick={async () => {
              if (!token) return
              try {
                await api.enableConsole(token, projectId, serverId)
                pushToast({ kind: 'success', title: '图形控制台已配置，启动虚拟机后即可连接' })
              } catch (err) { pushToast({ kind: 'error', title: formatApiError(err) }) }
            }}>启用图形控制台</button>}
          {server.spec.image_format === 'iso' && <button type="button" className="btn btn-secondary"
            disabled={!isReady || !isShutOff} onClick={async () => {
              if (!token) return
              try {
                await api.ejectISO(token, projectId, serverId)
                await reload()
              } catch (err) { pushToast({ kind: 'error', title: formatApiError(err) }) }
            }}>弹出安装 ISO</button>}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              void reload()
              if (isReady) void fetchRuntime()
            }}
          >
            <RefreshCw size={15} className={runtimeLoading ? 'spin' : ''} />
            <span>刷新详情与运行态</span>
          </button>
          {server.status === 'error' && (
            <button
              type="button"
              className="btn btn-warning"
              disabled={powerBusy}
              onClick={() => void handleRetry()}
            >
              <RotateCcw size={15} />
              <span>重试失败操作</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-danger-outline"
            disabled={deleting || server.status === 'pending'}
            onClick={() => setConfirmDeleteOpen(true)}
          >
            <Trash2 size={15} />
            <span>删除虚拟机</span>
          </button>
        </div>
      </div>

      {server.status === 'error' && (
        <div className="alert-banner alert-danger" role="alert">
          <div>
            <strong>资源操作异常 ({operationLabel(server.operation)})</strong>
            <div>{server.error || '控制端未返回具体错误原因，请查看宿主机日志。'}</div>
          </div>
        </div>
      )}

      {/* Power Control Panel */}
      <section className="card section-card">
        <div className="card-header">
          <div className="card-title-row">
            <Power size={18} />
            <h2>电源控制与实时运行态</h2>
          </div>
          {isReady && (
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => void fetchRuntime()}
              disabled={runtimeLoading}
            >
              <RefreshCw size={13} className={runtimeLoading ? 'spin' : ''} />
              <span>读取 runtime</span>
            </button>
          )}
        </div>

        {!isReady ? (
          <p className="text-muted">
            当前资源处于 <code>{server.status}</code> 状态，待变为 <code>ready</code> 后可查询实时电源状态与执行电源指令。
          </p>
        ) : (
          <>
            <div className="power-toolbar">
              <button
                type="button"
                className="btn btn-success"
                disabled={powerBusy || isRunning}
                onClick={() => void handlePowerAction('start')}
              >
                <Play size={15} />
                <span>启动 (start)</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                disabled={powerBusy || isShutOff}
                onClick={() => void handlePowerAction('shutdown')}
              >
                <PowerOff size={15} />
                <span>正常关机 (shutdown)</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                disabled={powerBusy || isShutOff}
                onClick={() => void handlePowerAction('reboot')}
              >
                <RotateCw size={15} />
                <span>重启 (reboot)</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                disabled={powerBusy || !isRunning}
                onClick={() => void handlePowerAction('suspend')}
              >
                <Pause size={15} />
                <span>挂起 (suspend)</span>
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                disabled={powerBusy || !isPaused}
                onClick={() => void handlePowerAction('resume')}
              >
                <Play size={15} />
                <span>恢复 (resume)</span>
              </button>

              <button
                type="button"
                className="btn btn-danger-outline"
                disabled={powerBusy || isShutOff}
                onClick={() => setConfirmStopOpen(true)}
              >
                <Unplug size={15} />
                <span>强制断电 (stop)</span>
              </button>
            </div>

            <div className="hint-box">
              <strong>电源状态说明：</strong>
              <span>
                <code>shutdown</code> 通过 ACPI 向来宾发送关机信号，需要来宾系统配合；等待期间界面保留最近一次观测的{' '}
                <code>power_state</code>。<code>stop</code> 会立即强制断电。所有操作返回 202 后都会自动轮询{' '}
                <code>GET /runtime</code> 确认实际状态变化。
              </span>
            </div>
          </>
        )}
      </section>

      <div className="detail-grid-2">
        {/* Compute & Placement */}
        <section className="card">
          <div className="card-header">
            <div className="card-title-row">
              <Cpu size={18} />
              <h2>计算规格与宿主机归属</h2>
            </div>
          </div>
          <div className="kv-list">
            <div className="kv-item">
              <span className="text-muted">调度节点 (node_id)</span>
              <span>
                <code className="mono-id">{serverOwnerNode(server)}</code>
                {!server.node_id && <small className="text-muted"> (历史记录缺省归属 local)</small>}
              </span>
            </div>
            <div className="kv-item">
              <span className="text-muted">vCPU / 内存</span>
              <span>
                {server.spec.vcpus} vCPU · {formatMiB(server.spec.memory_mib)}
              </span>
            </div>
            <div className="kv-item">
              <span className="text-muted">系统盘容量</span>
              <span>{server.spec.disk_gib} GiB</span>
            </div>
            <div className="kv-item">
              <span className="text-muted">源镜像</span>
              <span>
                {image ? `${image.name} (${formatBytes(image.spec.size_bytes)})` : server.spec.image_id}
              </span>
            </div>
            <div className="kv-item">
              <span className="text-muted">SSH 公钥注入</span>
              <span>{server.spec.ssh_public_key ? '已配置 cloud-init 公钥' : '未配置'}</span>
            </div>
            <div className="kv-item">
              <span className="text-muted">创建时间</span>
              <span>{formatTime(server.created_at)}</span>
            </div>
          </div>
        </section>

        {/* Network, Port, Security Groups & Floating IP */}
        <section className="card">
          <div className="card-header">
            <div className="card-title-row">
              <Network size={18} />
              <h2>网络接口、安全组与浮动 IP</h2>
            </div>
            {server.port && isReady && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => {
                  setSgSelection(server.spec.security_group_ids ?? [])
                  setSgModalOpen(true)
                }}
              >
                <Shield size={13} />
                <span>更换安全组</span>
              </button>
            )}
          </div>
          <div className="kv-list">
            <div className="kv-item">
              <span className="text-muted">所属网络</span>
              <span>
                {network
                  ? `${network.name} (${network.spec.network_mode || 'nat'} · ${network.cidr || '—'})`
                  : server.spec.network_id}
              </span>
            </div>
            <div className="kv-item">
              <span className="text-muted">固定 IPv4 (port.ipv4)</span>
              <code className="mono-id">{server.port?.ipv4 ?? '— (NAT 模式)'}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">MAC 地址 (port.mac)</span>
              <code className="mono-id">{server.port?.mac ?? '—'}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">OVN Chassis (port.chassis)</span>
              <code className="mono-id">{server.port?.chassis ?? '—'}</code>
            </div>
            <div className="kv-item">
              <span className="text-muted">已绑定浮动 IP</span>
              {boundFloatingIP ? (
                <span>
                  <code className="mono-id">{boundFloatingIP.floating_ip?.address}</code>{' '}
                  <ResourceStatusBadge status={boundFloatingIP.status} />
                </span>
              ) : (
                <span className="text-muted">
                  未绑定 ·{' '}
                  <Link to={`/projects/${encodeURIComponent(projectId)}/floating-ips`}>
                    前往浮动 IP 管理
                  </Link>
                </span>
              )}
            </div>
            <div className="kv-item">
              <span className="text-muted">已绑定安全组</span>
              <span>
                {(server.spec.security_group_ids ?? []).length === 0 ? (
                  <span className="text-muted">未绑定（沿用网络默认转发）</span>
                ) : (
                  (server.spec.security_group_ids ?? [])
                    .map((id) => securityGroups.find((g) => g.id === id)?.name || id.slice(0, 8))
                    .join(', ')
                )}
              </span>
            </div>
          </div>
        </section>
      </div>

      {/* Storage: Volumes & Snapshot */}
      <section className="card section-card">
        <div className="card-header">
          <div className="card-title-row">
            <HardDrive size={18} />
            <h2>数据卷挂载与系统盘快照</h2>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            disabled={!isReady || !isShutOff || server.status !== 'ready'}
            onClick={() => setSnapshotModalOpen(true)}
            title={isShutOff ? '创建离线系统盘快照' : '创建快照前需先正常关机 (shut off)'}
          >
            <Camera size={14} />
            <span>创建系统盘快照</span>
          </button>
        </div>

        {!isShutOff && isReady && (
          <p className="text-muted">
            提示：挂卸数据卷和系统盘快照均要求虚拟机处于 <code>shut off</code> 状态。
          </p>
        )}

        <div className="volume-attach-row">
          <select
            aria-label="选择可挂载的数据卷"
            value={attachVolumeId}
            onChange={(e) => setAttachVolumeId(e.target.value)}
            disabled={!isReady || !isShutOff || volumeBusy || availableVolumes.length === 0}
          >
            <option value="">
              {availableVolumes.length === 0 ? '无可用就绪数据卷' : '选择要挂载的数据卷…'}
            </option>
            {availableVolumes.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} ({v.spec.disk_gib} GiB · {v.id.slice(0, 8)})
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={!attachVolumeId || !isReady || !isShutOff || volumeBusy}
            onClick={() => void handleAttachVolume()}
          >
            挂载卷
          </button>
        </div>

        {attachedVolumeIds.length === 0 ? (
          <p className="text-muted">当前未挂载独立数据卷。</p>
        ) : (
          <table className="data-table compact">
            <thead>
              <tr>
                <th>卷名称 / ID</th>
                <th>容量</th>
                <th>状态</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {attachedVolumeIds.map((vid) => {
                const vol = volumes.find((v) => v.id === vid)
                return (
                  <tr key={vid}>
                    <td>
                      <strong>{vol?.name || '数据卷'}</strong>{' '}
                      <code className="mono-id">{vid}</code>
                    </td>
                    <td>{vol ? `${vol.spec.disk_gib} GiB` : '—'}</td>
                    <td>{vol ? <ResourceStatusBadge status={vol.status} /> : '—'}</td>
                    <td className="text-right">
                      <button
                        type="button"
                        className="btn btn-xs btn-secondary"
                        disabled={!isReady || !isShutOff || volumeBusy}
                        onClick={() => void handleDetachVolume(vid)}
                      >
                        卸载
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}

        {trackedSnapshot && (
          <div className="snapshot-tracker">
            <div>
              <strong>快照任务跟踪: {trackedSnapshot.name}</strong>{' '}
              <code className="mono-id">{trackedSnapshot.id}</code>
            </div>
            <div className="snapshot-tracker-right">
              <ResourceStatusBadge
                status={trackedSnapshot.status}
                operation={trackedSnapshot.operation}
              />
              {trackedSnapshot.status === 'pending' && (
                <button
                  type="button"
                  className="btn btn-xs btn-danger-outline"
                  onClick={() => void handleCancelSnapshot()}
                >
                  取消快照
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Migration */}
      <section className="card section-card">
        <div className="card-header">
          <div className="card-title-row">
            <ArrowRightLeft size={18} />
            <h2>虚拟机迁移 (冷迁移 / 热迁移)</h2>
          </div>
        </div>

        {server.migration && (
          <div className="migration-panel">
            <div className="migration-header">
              <div>
                <strong>最近迁移任务</strong>{' '}
                <code className="mono-id">{server.migration.id}</code> ·{' '}
                <span>{server.migration.mode === 'live' ? '在线热迁移 (live)' : '冷迁移 (cold)'}</span>
              </div>
              <MigrationStageBadge stage={server.migration.stage} />
            </div>

            <div className="migration-steps">
              {MIGRATION_STEPS.map((step) => {
                const idx = MIGRATION_STEPS.indexOf(step)
                const curIdx = MIGRATION_STEPS.indexOf(
                  server.migration!.stage as (typeof MIGRATION_STEPS)[number],
                )
                const reached =
                  server.migration!.stage === 'succeeded' ||
                  (curIdx !== -1 && curIdx >= idx)
                return (
                  <div
                    key={step}
                    className={`mig-step ${reached ? 'mig-step-active' : ''}`}
                  >
                    {step}
                  </div>
                )
              })}
              {(server.migration.stage === 'succeeded' ||
                server.migration.stage === 'rolled_back') && (
                <div
                  className={`mig-step ${
                    server.migration.stage === 'succeeded'
                      ? 'mig-step-success'
                      : 'mig-step-danger'
                  }`}
                >
                  {server.migration.stage}
                </div>
              )}
            </div>

            <div className="kv-list inline-kv">
              <div className="kv-item">
                <span className="text-muted">路径</span>
                <code className="mono-id">
                  {server.migration.source_node_id} → {server.migration.target_node_id}
                </code>
              </div>
              <div className="kv-item">
                <span className="text-muted">开始 / 结束</span>
                <span>
                  {formatTime(server.migration.created_at)} /{' '}
                  {formatTime(server.migration.finished_at)}
                </span>
              </div>
              {server.migration.udp_guard && (
                <div className="kv-item">
                  <span className="text-muted">OVN 保护标志</span>
                  <span>
                    <code>udp_guard=true</code>
                    {server.migration.udp_recovery ? ', udp_recovery=true' : ''}
                  </span>
                </div>
              )}
              {server.migration.message && (
                <div className="kv-item">
                  <span className="text-muted">说明</span>
                  <span>{server.migration.message}</span>
                </div>
              )}
            </div>
          </div>
        )}

        <form onSubmit={handleMigrate} className="inline-form">
          <div className="field">
            <label htmlFor="mig-mode">迁移模式</label>
            <select
              id="mig-mode"
              value={migMode}
              onChange={(e) => setMigMode(e.target.value as MigrationMode)}
              disabled={!isReady || migBusy}
            >
              <option value="live">在线热迁移 (live · 需 running)</option>
              <option value="cold">离线冷迁移 (cold · 需 shut off)</option>
            </select>
          </div>

          <div className="field flex-1">
            <label htmlFor="mig-target">
              目标节点 ID {user?.admin ? '(管理员可选节点)' : '(成员请输入已知目标节点 ID)'}
            </label>
            {user?.admin && candidateNodes.length > 0 ? (
              <select
                id="mig-target"
                value={migTargetNodeId}
                onChange={(e) => setMigTargetNodeId(e.target.value)}
                disabled={!isReady || migBusy}
              >
                <option value="">选择目标节点…</option>
                {candidateNodes.map((n) => (
                  <option key={n.id} value={n.id} disabled={!n.enabled || !n.online}>
                    {n.name} ({n.id}) · {n.online ? '在线' : '离线'} ·{' '}
                    {n.enabled ? '可调度' : '已暂停'} · 可用 {n.available.vcpus} vCPU /{' '}
                    {formatMiB(n.available.memory_mib)}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="mig-target"
                type="text"
                value={migTargetNodeId}
                onChange={(e) => setMigTargetNodeId(e.target.value)}
                placeholder="输入目标节点 ID"
                disabled={!isReady || migBusy}
              />
            )}
          </div>

          <button
            type="submit"
            className="btn btn-primary"
            disabled={!isReady || migBusy || !migTargetNodeId.trim()}
          >
            {migBusy ? '提交中…' : '发起迁移'}
          </button>
        </form>
      </section>

      {/* Modals */}
      <Modal
        open={confirmStopOpen}
        title="确认强制断电 (stop)"
        onClose={() => setConfirmStopOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConfirmStopOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => {
                setConfirmStopOpen(false)
                void handlePowerAction('stop')
              }}
            >
              确认强制断电
            </button>
          </>
        }
      >
        <p>
          强制断电相当于直接切断虚拟机电源，可能导致来宾内存中未刷盘的数据丢失。如果来宾支持 ACPI，建议优先使用「正常关机 (shutdown)」。
        </p>
      </Modal>

      <Modal
        open={confirmDeleteOpen}
        title="确认删除虚拟机"
        onClose={() => setConfirmDeleteOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setConfirmDeleteOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => void handleDelete()}
            >
              确认删除
            </button>
          </>
        }
      >
        <p>
          将强制关闭并删除虚拟机 <strong>{server.name}</strong> 的系统盘。独立数据卷会解除关联并继续保留在项目中。若虚拟机仍绑定浮动 IP 或处于迁移/快照保护中，服务端会返回 409。
        </p>
      </Modal>

      <Modal
        open={snapshotModalOpen}
        title="创建系统盘快照"
        onClose={() => setSnapshotModalOpen(false)}
      >
        <form onSubmit={handleCreateSnapshot} className="stack-form">
          <div className="field">
            <label htmlFor="snap-name">新镜像名称</label>
            <input
              id="snap-name"
              type="text"
              value={snapshotName}
              onChange={(e) => setSnapshotName(e.target.value)}
              placeholder="例如 before-upgrade"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="snap-format">封装格式</label>
            <select id="snap-format" value={snapshotFormat} onChange={e => setSnapshotFormat(e.target.value as DiskFormat)}>
              {diskFormats.map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}
            </select>
          </div>
          <p className="text-muted">
            快照仅复制系统盘为独立镜像，转换期间源虚拟机将受保护，禁止启动、删除或迁移。
          </p>
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setSnapshotModalOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary">
              开始快照
            </button>
          </div>
        </form>
      </Modal>

      <Modal
        open={sgModalOpen}
        title="整体替换虚拟机安全组"
        onClose={() => setSgModalOpen(false)}
      >
        <form onSubmit={handleSaveSecurityGroups} className="stack-form">
          <p className="text-muted">
            将提交完整安全组 ID 列表，传空列表会解除全部组级过滤；绑定空规则组会阻止普通新连接。
          </p>
          {securityGroups.filter((g) => g.status === 'ready').length === 0 ? (
            <p className="text-muted">当前项目没有就绪的安全组。</p>
          ) : (
            <div className="checkbox-grid">
              {securityGroups
                .filter((g) => g.status === 'ready')
                .map((sg) => (
                  <label key={sg.id} className="checkbox-pill">
                    <input
                      type="checkbox"
                      checked={sgSelection.includes(sg.id)}
                      onChange={(e) => {
                        if (e.target.checked) {
                          setSgSelection((prev) => [...prev, sg.id])
                        } else {
                          setSgSelection((prev) => prev.filter((id) => id !== sg.id))
                        }
                      }}
                    />
                    <span>{sg.name}</span>
                  </label>
                ))}
            </div>
          )}
          <div className="modal-actions-end">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setSgModalOpen(false)}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={sgBusy}>
              {sgBusy ? '提交中…' : '保存安全组绑定'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
