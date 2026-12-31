import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  Alert,
  AlertTitle,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Divider,
  FormControlLabel,
  FormGroup,
  Grid,
  Link as MuiLink,
  MenuItem,
  Paper,
  Stack,
  Step,
  StepLabel,
  Stepper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material'
import ArrowBackIcon from '@mui/icons-material/ArrowBack'
import CompareArrowsIcon from '@mui/icons-material/CompareArrows'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined'
import DesktopWindowsOutlinedIcon from '@mui/icons-material/DesktopWindowsOutlined'
import EjectIcon from '@mui/icons-material/Eject'
import HubOutlinedIcon from '@mui/icons-material/HubOutlined'
import MemoryOutlinedIcon from '@mui/icons-material/MemoryOutlined'
import PauseIcon from '@mui/icons-material/Pause'
import PhotoCameraOutlinedIcon from '@mui/icons-material/PhotoCameraOutlined'
import PlayArrowIcon from '@mui/icons-material/PlayArrow'
import PowerOffIcon from '@mui/icons-material/PowerOff'
import PowerSettingsNewIcon from '@mui/icons-material/PowerSettingsNew'
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import RestartAltIcon from '@mui/icons-material/RestartAlt'
import SecurityOutlinedIcon from '@mui/icons-material/SecurityOutlined'
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined'
import { api } from '../api/endpoints'
import { ApiError, formatApiError, isAbortError } from '../api/client'
import {
  diskFormats,
  serverOwnerNode,
  type DiskFormat,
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
import {
  formatBytes,
  formatMiB,
  formatTime,
  operationLabel,
} from '../utils/format'

const MIGRATION_STEPS = ['queued', 'transferring', 'committing'] as const

function KvRow({ label, value }: { label: React.ReactNode; value: React.ReactNode }) {
  return (
    <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center" }} spacing={2}>
      <Typography variant="body2" color="text.secondary" sx={{ flexShrink: 0 }}>
        {label}
      </Typography>
      <Box sx={{ textAlign: 'right', minWidth: 0, wordBreak: 'break-word' }}>{value}</Box>
    </Stack>
  )
}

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

  const [volumes, setVolumes] = useState<Resource[]>([])
  const [securityGroups, setSecurityGroups] = useState<Resource[]>([])
  const [floatingIPs, setFloatingIPs] = useState<Resource[]>([])
  const [network, setNetwork] = useState<Resource | null>(null)
  const [image, setImage] = useState<Resource | null>(null)
  const [nodes, setNodes] = useState<NodeView[]>([])

  const [snapshotModalOpen, setSnapshotModalOpen] = useState(false)
  const [snapshotName, setSnapshotName] = useState('')
  const [snapshotFormat, setSnapshotFormat] = useState<DiskFormat>('raw')
  const [consoleScope, setConsoleScope] = useState('')
  const [trackedSnapshot, setTrackedSnapshot] = useState<Resource | null>(null)

  const [attachVolumeId, setAttachVolumeId] = useState('')
  const [volumeBusy, setVolumeBusy] = useState(false)

  const [sgModalOpen, setSgModalOpen] = useState(false)
  const [sgSelection, setSgSelection] = useState<string[]>([])
  const [sgBusy, setSgBusy] = useState(false)

  const [migTargetNodeId, setMigTargetNodeId] = useState('')
  const [migMode, setMigMode] = useState<MigrationMode>('live')
  const [migBusy, setMigBusy] = useState(false)
  const notifiedMigrationRef = useRef<string | null>(null)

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

  useEffect(() => {
    if (server?.status !== 'ready') return
    const controller = new AbortController()
    void fetchRuntime(controller.signal)
    return () => controller.abort()
  }, [server?.status, server?.id, fetchRuntime])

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
          void loadAuxData(fresh, controller.signal)
          if (fresh.status === 'ready') {
            void fetchRuntime(controller.signal)
          }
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
      const img = await api.createSnapshot(
        token,
        projectId,
        server.id,
        snapshotName.trim(),
        snapshotFormat,
      )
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
    () => volumes.filter((v) => v.status === 'ready' && !attachedVolumeIds.includes(v.id)),
    [volumes, attachedVolumeIds],
  )
  const boundFloatingIP = useMemo(
    () => floatingIPs.find((f) => f.floating_ip?.server_id === server?.id),
    [floatingIPs, server?.id],
  )
  const candidateNodes = useMemo(
    () => nodes.filter((n) => server && n.id !== serverOwnerNode(server)),
    [nodes, server],
  )

  if (loading && !server) {
    return <LoadingState message="正在加载虚拟机详情…" />
  }

  if (error && !server) {
    return (
      <Box>
        <Button
          component={Link}
          to={`/projects/${encodeURIComponent(projectId)}/servers`}
          startIcon={<ArrowBackIcon />}
          size="small"
          sx={{ mb: 2 }}
        >
          返回虚拟机列表
        </Button>
        <ErrorBanner error={error} onRetry={() => void reload()} />
      </Box>
    )
  }

  if (!server) return null

  const isReady = server.status === 'ready'
  const isShutOff = powerState === 'shut off'
  const isRunning = powerState === 'running'
  const isPaused = powerState === 'paused' || powerState === 'pmsuspended'

  const migrationSteps = server.migration
    ? [
        ...MIGRATION_STEPS,
        ...(server.migration.stage === 'succeeded' || server.migration.stage === 'rolled_back'
          ? [server.migration.stage]
          : []),
      ]
    : []
  const activeMigrationStep = server.migration
    ? server.migration.stage === 'succeeded'
      ? migrationSteps.length
      : Math.max(0, migrationSteps.indexOf(server.migration.stage))
    : 0

  return (
    <Box>
      <Box sx={{ mb: 1.5 }}>
        <Button
          component={Link}
          to={`/projects/${encodeURIComponent(projectId)}/servers`}
          startIcon={<ArrowBackIcon fontSize="small" />}
          size="small"
          color="secondary"
        >
          返回虚拟机列表
        </Button>
      </Box>

      <Stack
        direction={{ xs: 'column', lg: 'row' }}
        spacing={2}
        sx={{ justifyContent: "space-between", alignItems: { xs: 'flex-start', lg: 'flex-start' }, mb: 2.5 }}
      >
        <Box>
          <Stack direction="row" spacing={1.25} useFlexGap sx={{ alignItems: "center", flexWrap: "wrap", mb: 0.75 }}>
            <Typography variant="h1" component="h1">
              {server.name}
            </Typography>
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
          </Stack>
          <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap" }} useFlexGap>
            <Typography variant="body2" color="text.secondary">
              ID: <code className="mono-id">{server.id}</code>
            </Typography>
            <Typography variant="body2" color="text.secondary">
              宿主机: <code className="mono-id">{serverOwnerNode(server)}</code>
            </Typography>
            {runtimeCheckedAt && (
              <Typography variant="body2" color="text.secondary">
                运行态最近刷新: {formatTime(runtimeCheckedAt)}
              </Typography>
            )}
          </Stack>
        </Box>

        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }} useFlexGap>
          <Button
            variant="outlined"
            color="primary"
            startIcon={<DesktopWindowsOutlinedIcon fontSize="small" />}
            disabled={!isReady || !isRunning}
            onClick={() => setConsoleScope(scopeKey)}
          >
            打开 noVNC 控制台
          </Button>
          {consoleScope === scopeKey && token && (
            <GraphicalConsole
              token={token}
              projectId={projectId}
              serverId={serverId}
              onClose={() => setConsoleScope('')}
            />
          )}
          {isReady && isShutOff && (
            <Button
              variant="outlined"
              color="secondary"
              onClick={async () => {
                if (!token) return
                try {
                  await api.enableConsole(token, projectId, serverId)
                  pushToast({ kind: 'success', title: '图形控制台已配置，启动虚拟机后即可连接' })
                } catch (err) {
                  pushToast({ kind: 'error', title: formatApiError(err) })
                }
              }}
            >
              启用图形控制台
            </Button>
          )}
          {server.spec.image_format === 'iso' && (
            <Button
              variant="outlined"
              color="secondary"
              startIcon={<EjectIcon fontSize="small" />}
              disabled={!isReady || !isShutOff}
              onClick={async () => {
                if (!token) return
                try {
                  await api.ejectISO(token, projectId, serverId)
                  await reload()
                } catch (err) {
                  pushToast({ kind: 'error', title: formatApiError(err) })
                }
              }}
            >
              弹出安装 ISO
            </Button>
          )}
          <Button
            variant="outlined"
            color="secondary"
            startIcon={<RefreshIcon className={runtimeLoading ? 'spin' : ''} />}
            onClick={() => {
              void reload()
              if (isReady) void fetchRuntime()
            }}
          >
            刷新详情与运行态
          </Button>
          {server.status === 'error' && (
            <Button
              variant="contained"
              color="warning"
              startIcon={<ReplayIcon />}
              disabled={powerBusy}
              onClick={() => void handleRetry()}
            >
              重试失败操作
            </Button>
          )}
          <Button
            variant="outlined"
            color="error"
            startIcon={<DeleteOutlineIcon />}
            disabled={deleting || server.status === 'pending'}
            onClick={() => setConfirmDeleteOpen(true)}
          >
            删除虚拟机
          </Button>
        </Stack>
      </Stack>

      <Stack spacing={2.5}>
        {server.status === 'error' && (
          <Alert severity="error" role="alert">
            <AlertTitle sx={{ fontWeight: 600 }}>
              资源操作异常 ({operationLabel(server.operation)})
            </AlertTitle>
            {server.error || '控制端未返回具体错误原因，请查看宿主机日志。'}
          </Alert>
        )}

        {/* Power Control Panel */}
        <Card>
          <CardContent>
            <Stack
              direction="row"
              sx={{ justifyContent: "space-between", alignItems: "center", mb: 2 }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <PowerSettingsNewIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  电源控制与实时运行态
                </Typography>
              </Stack>
              {isReady && (
                <Button
                  size="small"
                  variant="outlined"
                  color="secondary"
                  startIcon={<RefreshIcon fontSize="small" className={runtimeLoading ? 'spin' : ''} />}
                  onClick={() => void fetchRuntime()}
                  disabled={runtimeLoading}
                >
                  读取 runtime
                </Button>
              )}
            </Stack>

            {!isReady ? (
              <Typography variant="body2" color="text.secondary">
                当前资源处于 <code>{server.status}</code> 状态，待变为 <code>ready</code> 后可查询实时电源状态与执行电源指令。
              </Typography>
            ) : (
              <Stack spacing={2}>
                <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }} useFlexGap>
                  <Button
                    variant="contained"
                    color="success"
                    startIcon={<PlayArrowIcon />}
                    disabled={powerBusy || isRunning}
                    onClick={() => void handlePowerAction('start')}
                  >
                    启动 (start)
                  </Button>
                  <Button
                    variant="outlined"
                    color="secondary"
                    startIcon={<PowerSettingsNewIcon />}
                    disabled={powerBusy || isShutOff}
                    onClick={() => void handlePowerAction('shutdown')}
                  >
                    正常关机 (shutdown)
                  </Button>
                  <Button
                    variant="outlined"
                    color="secondary"
                    startIcon={<RestartAltIcon />}
                    disabled={powerBusy || isShutOff}
                    onClick={() => void handlePowerAction('reboot')}
                  >
                    重启 (reboot)
                  </Button>
                  <Button
                    variant="outlined"
                    color="secondary"
                    startIcon={<PauseIcon />}
                    disabled={powerBusy || !isRunning}
                    onClick={() => void handlePowerAction('suspend')}
                  >
                    挂起 (suspend)
                  </Button>
                  <Button
                    variant="outlined"
                    color="secondary"
                    startIcon={<PlayArrowIcon />}
                    disabled={powerBusy || !isPaused}
                    onClick={() => void handlePowerAction('resume')}
                  >
                    恢复 (resume)
                  </Button>
                  <Button
                    variant="outlined"
                    color="error"
                    startIcon={<PowerOffIcon />}
                    disabled={powerBusy || isShutOff}
                    onClick={() => setConfirmStopOpen(true)}
                  >
                    强制断电 (stop)
                  </Button>
                </Stack>

                <Alert severity="info" variant="outlined">
                  <strong>电源状态说明：</strong>
                  <code>shutdown</code> 通过 ACPI 向来宾发送关机信号，需要来宾系统配合；等待期间界面保留最近一次观测的{' '}
                  <code>power_state</code>。<code>stop</code> 会立即强制断电。所有操作返回 202 后都会自动轮询{' '}
                  <code>GET /runtime</code> 确认实际状态变化。
                </Alert>
              </Stack>
            )}
          </CardContent>
        </Card>

        <Grid container spacing={2.5}>
          {/* Compute & Placement */}
          <Grid size={{ xs: 12, md: 6 }}>
            <Card sx={{ height: '100%' }}>
              <CardContent>
                <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                  <MemoryOutlinedIcon fontSize="small" color="primary" />
                  <Typography variant="h2" component="h2">
                    计算规格与宿主机归属
                  </Typography>
                </Stack>
                <Stack divider={<Divider />} spacing={1.25}>
                  <KvRow
                    label="调度节点 (node_id)"
                    value={
                      <Typography variant="body2">
                        <code className="mono-id">{serverOwnerNode(server)}</code>
                        {!server.node_id && (
                          <Typography component="span" variant="caption" color="text.secondary">
                            {' '}
                            (历史记录缺省归属 local)
                          </Typography>
                        )}
                      </Typography>
                    }
                  />
                  <KvRow
                    label="vCPU / 内存"
                    value={
                      <Typography variant="body2">
                        {server.spec.vcpus} vCPU · {formatMiB(server.spec.memory_mib)}
                      </Typography>
                    }
                  />
                  <KvRow
                    label="系统盘容量"
                    value={<Typography variant="body2">{server.spec.disk_gib} GiB</Typography>}
                  />
                  <KvRow
                    label="源镜像"
                    value={
                      <Typography variant="body2">
                        {image
                          ? `${image.name || server.spec.image_id} (${formatBytes(image.spec?.size_bytes)})`
                          : server.spec.image_id}
                      </Typography>
                    }
                  />
                  <KvRow
                    label="SSH 公钥注入"
                    value={
                      <Typography variant="body2">
                        {server.spec.ssh_public_key ? '已配置 cloud-init 公钥' : '未配置'}
                      </Typography>
                    }
                  />
                  <KvRow
                    label="创建时间"
                    value={<Typography variant="body2">{formatTime(server.created_at)}</Typography>}
                  />
                </Stack>
              </CardContent>
            </Card>
          </Grid>

          {/* Network, Port, Security Groups & Floating IP */}
          <Grid size={{ xs: 12, md: 6 }}>
            <Card sx={{ height: '100%' }}>
              <CardContent>
                <Stack
                  direction="row"
                  sx={{ justifyContent: "space-between", alignItems: "center", mb: 2 }}
                >
                  <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                    <HubOutlinedIcon fontSize="small" color="primary" />
                    <Typography variant="h2" component="h2">
                      网络接口、安全组与浮动 IP
                    </Typography>
                  </Stack>
                  {server.port && isReady && (
                    <Button
                      size="small"
                      variant="outlined"
                      color="secondary"
                      startIcon={<SecurityOutlinedIcon fontSize="small" />}
                      onClick={() => {
                        setSgSelection(server.spec.security_group_ids ?? [])
                        setSgModalOpen(true)
                      }}
                    >
                      更换安全组
                    </Button>
                  )}
                </Stack>
                <Stack divider={<Divider />} spacing={1.25}>
                  <KvRow
                    label="所属网络"
                    value={
                      <Typography variant="body2">
                        {network?.spec
                          ? `${network.name} (${network.spec.network_mode || 'nat'} · ${network.cidr || '—'})`
                          : server.spec.network_id}
                      </Typography>
                    }
                  />
                  <KvRow
                    label="固定 IPv4 (port.ipv4)"
                    value={<code className="mono-id">{server.port?.ipv4 ?? '— (NAT 模式)'}</code>}
                  />
                  <KvRow
                    label="MAC 地址 (port.mac)"
                    value={<code className="mono-id">{server.port?.mac ?? '—'}</code>}
                  />
                  <KvRow
                    label="OVN Chassis (port.chassis)"
                    value={<code className="mono-id">{server.port?.chassis ?? '—'}</code>}
                  />
                  <KvRow
                    label="已绑定浮动 IP"
                    value={
                      boundFloatingIP ? (
                        <Stack direction="row" spacing={1} sx={{ alignItems: "center", justifyContent: "flex-end" }}>
                          <code className="mono-id">{boundFloatingIP.floating_ip?.address}</code>
                          <ResourceStatusBadge status={boundFloatingIP.status} />
                        </Stack>
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          未绑定 ·{' '}
                          <MuiLink
                            component={Link}
                            to={`/projects/${encodeURIComponent(projectId)}/floating-ips`}
                            underline="hover"
                          >
                            前往浮动 IP 管理
                          </MuiLink>
                        </Typography>
                      )
                    }
                  />
                  <KvRow
                    label="已绑定安全组"
                    value={
                      (server.spec.security_group_ids ?? []).length === 0 ? (
                        <Typography variant="body2" color="text.secondary">
                          未绑定（沿用网络默认转发）
                        </Typography>
                      ) : (
                        <Typography variant="body2">
                          {(server.spec.security_group_ids ?? [])
                            .map((id) => securityGroups.find((g) => g.id === id)?.name || id.slice(0, 8))
                            .join(', ')}
                        </Typography>
                      )
                    }
                  />
                </Stack>
              </CardContent>
            </Card>
          </Grid>
        </Grid>

        {/* Storage: Volumes & Snapshot */}
        <Card>
          <CardContent>
            <Stack
              direction="row"
              spacing={1}
              sx={{ justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", mb: 2 }}
            >
              <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <StorageOutlinedIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  数据卷挂载与系统盘快照
                </Typography>
              </Stack>
              <Button
                size="small"
                variant="outlined"
                color="secondary"
                startIcon={<PhotoCameraOutlinedIcon fontSize="small" />}
                disabled={!isReady || !isShutOff || server.status !== 'ready'}
                onClick={() => setSnapshotModalOpen(true)}
                title={isShutOff ? '创建离线系统盘快照' : '创建快照前需先正常关机 (shut off)'}
              >
                创建系统盘快照
              </Button>
            </Stack>

            <Stack spacing={2}>
              {!isShutOff && isReady && (
                <Typography variant="body2" color="text.secondary">
                  提示：挂卸数据卷和系统盘快照均要求虚拟机处于 <code>shut off</code> 状态。
                </Typography>
              )}

              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ alignItems: { xs: 'stretch', sm: 'center' } }}>
                <TextField
                  select
                  aria-label="选择可挂载的数据卷"
                  slotProps={{
                    select: {
                      displayEmpty: true,
                      inputProps: { 'aria-label': '选择可挂载的数据卷' },
                    },
                  }}
                  value={attachVolumeId}
                  onChange={(e) => setAttachVolumeId(e.target.value)}
                  disabled={!isReady || !isShutOff || volumeBusy || availableVolumes.length === 0}
                  sx={{ minWidth: { sm: 240 }, maxWidth: { sm: 380 } }}
                >
                  <MenuItem value="">
                    {availableVolumes.length === 0 ? '无可用就绪数据卷' : '选择要挂载的数据卷…'}
                  </MenuItem>
                  {availableVolumes.map((v) => (
                    <MenuItem key={v.id} value={v.id}>
                      {v.name} ({v.spec.disk_gib} GiB · {v.id.slice(0, 8)})
                    </MenuItem>
                  ))}
                </TextField>
                <Button
                  variant="contained"
                  size="small"
                  disabled={!attachVolumeId || !isReady || !isShutOff || volumeBusy}
                  onClick={() => void handleAttachVolume()}
                >
                  挂载卷
                </Button>
              </Stack>

              {attachedVolumeIds.length === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  当前未挂载独立数据卷。
                </Typography>
              ) : (
                <TableContainer component={Paper} variant="outlined">
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>卷名称 / ID</TableCell>
                        <TableCell>容量</TableCell>
                        <TableCell>状态</TableCell>
                        <TableCell align="right">操作</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {attachedVolumeIds.map((vid) => {
                        const vol = volumes.find((v) => v.id === vid)
                        return (
                          <TableRow key={vid} hover>
                            <TableCell>
                              <Typography variant="body2" component="span" sx={{ fontWeight: 600 }}>
                                {vol?.name || '数据卷'}
                              </Typography>{' '}
                              <code className="mono-id">{vid}</code>
                            </TableCell>
                            <TableCell>{vol ? `${vol.spec.disk_gib} GiB` : '—'}</TableCell>
                            <TableCell>
                              {vol ? <ResourceStatusBadge status={vol.status} /> : '—'}
                            </TableCell>
                            <TableCell align="right">
                              <Button
                                size="small"
                                variant="outlined"
                                color="secondary"
                                disabled={!isReady || !isShutOff || volumeBusy}
                                onClick={() => void handleDetachVolume(vid)}
                              >
                                卸载
                              </Button>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </TableContainer>
              )}

              {trackedSnapshot && (
                <Paper variant="outlined" sx={{ p: 1.75, bgcolor: '#f8fafc' }}>
                  <Stack
                    direction={{ xs: 'column', sm: 'row' }}
                    sx={{ justifyContent: "space-between", alignItems: { xs: 'flex-start', sm: 'center' } }}
                    spacing={1}
                  >
                    <Typography variant="body2">
                      <strong>快照任务跟踪: {trackedSnapshot.name}</strong>{' '}
                      <code className="mono-id">{trackedSnapshot.id}</code>
                    </Typography>
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                      <ResourceStatusBadge
                        status={trackedSnapshot.status}
                        operation={trackedSnapshot.operation}
                      />
                      {trackedSnapshot.status === 'pending' && (
                        <Button
                          size="small"
                          variant="outlined"
                          color="error"
                          onClick={() => void handleCancelSnapshot()}
                        >
                          取消快照
                        </Button>
                      )}
                    </Stack>
                  </Stack>
                </Paper>
              )}
            </Stack>
          </CardContent>
        </Card>

        {/* Migration */}
        <Card>
          <CardContent>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
              <CompareArrowsIcon fontSize="small" color="primary" />
              <Typography variant="h2" component="h2">
                虚拟机迁移 (冷迁移 / 热迁移)
              </Typography>
            </Stack>

            <Stack spacing={2.25}>
              {server.migration && (
                <Paper variant="outlined" sx={{ p: 2, bgcolor: '#f8fafc' }}>
                  <Stack spacing={2}>
                    <Stack
                      direction={{ xs: 'column', sm: 'row' }}
                      sx={{ justifyContent: "space-between", alignItems: { xs: 'flex-start', sm: 'center' } }}
                      spacing={1}
                    >
                      <Typography variant="body2">
                        <strong>最近迁移任务</strong>{' '}
                        <code className="mono-id">{server.migration.id}</code> ·{' '}
                        {server.migration.mode === 'live' ? '在线热迁移 (live)' : '冷迁移 (cold)'}
                      </Typography>
                      <MigrationStageBadge stage={server.migration.stage} />
                    </Stack>

                    <Stepper activeStep={activeMigrationStep} alternativeLabel>
                      {migrationSteps.map((step) => (
                        <Step
                          key={step}
                          completed={
                            server.migration!.stage === 'succeeded' ||
                            migrationSteps.indexOf(step) < activeMigrationStep
                          }
                        >
                          <StepLabel error={step === 'rolled_back'}>{step}</StepLabel>
                        </Step>
                      ))}
                    </Stepper>

                    <Stack divider={<Divider />} spacing={1}>
                      <KvRow
                        label="路径"
                        value={
                          <code className="mono-id">
                            {server.migration.source_node_id} → {server.migration.target_node_id}
                          </code>
                        }
                      />
                      <KvRow
                        label="开始 / 结束"
                        value={
                          <Typography variant="body2">
                            {formatTime(server.migration.created_at)} /{' '}
                            {formatTime(server.migration.finished_at)}
                          </Typography>
                        }
                      />
                      {server.migration.udp_guard && (
                        <KvRow
                          label="OVN 保护标志"
                          value={
                            <Typography variant="body2">
                              <code>udp_guard=true</code>
                              {server.migration.udp_recovery ? ', udp_recovery=true' : ''}
                            </Typography>
                          }
                        />
                      )}
                      {server.migration.message && (
                        <KvRow
                          label="说明"
                          value={<Typography variant="body2">{server.migration.message}</Typography>}
                        />
                      )}
                    </Stack>
                  </Stack>
                </Paper>
              )}

              <Box component="form" onSubmit={handleMigrate}>
                <Stack
                  direction={{ xs: 'column', md: 'row' }}
                  spacing={1.5}
                  sx={{ alignItems: { xs: 'stretch', md: 'flex-end' } }}
                >
                  <TextField
                    id="mig-mode"
                    select
                    label="迁移模式"
                    value={migMode}
                    onChange={(e) => setMigMode(e.target.value as MigrationMode)}
                    disabled={!isReady || migBusy}
                    slotProps={{ inputLabel: { shrink: true } }}
                    sx={{ minWidth: { md: 240 }, maxWidth: { md: 280 } }}
                  >
                    <MenuItem value="live">在线热迁移 (live · 需 running)</MenuItem>
                    <MenuItem value="cold">离线冷迁移 (cold · 需 shut off)</MenuItem>
                  </TextField>

                  {user?.admin && candidateNodes.length > 0 ? (
                    <TextField
                      id="mig-target"
                      select
                      label="目标节点 ID (管理员可选节点)"
                      value={migTargetNodeId}
                      onChange={(e) => setMigTargetNodeId(e.target.value)}
                      disabled={!isReady || migBusy}
                      slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                      sx={{ flex: 1 }}
                    >
                      <MenuItem value="">选择目标节点…</MenuItem>
                      {candidateNodes.map((n) => (
                        <MenuItem key={n.id} value={n.id} disabled={!n.enabled || !n.online}>
                          {n.name} ({n.id}) · {n.online ? '在线' : '离线'} ·{' '}
                          {n.enabled ? '可调度' : '已暂停'} · 可用 {n.available.vcpus} vCPU /{' '}
                          {formatMiB(n.available.memory_mib)}
                        </MenuItem>
                      ))}
                    </TextField>
                  ) : (
                    <TextField
                      id="mig-target"
                      label={`目标节点 ID ${user?.admin ? '(管理员可选节点)' : '(成员请输入已知目标节点 ID)'}`}
                      value={migTargetNodeId}
                      onChange={(e) => setMigTargetNodeId(e.target.value)}
                      placeholder="输入目标节点 ID"
                      disabled={!isReady || migBusy}
                      sx={{ flex: 1 }}
                    />
                  )}

                  <Button
                    type="submit"
                    variant="contained"
                    disabled={!isReady || migBusy || !migTargetNodeId.trim()}
                  >
                    {migBusy ? '提交中…' : '发起迁移'}
                  </Button>
                </Stack>
              </Box>
            </Stack>
          </CardContent>
        </Card>
      </Stack>

      {/* Modals */}
      <Modal
        open={confirmStopOpen}
        title="确认强制断电 (stop)"
        onClose={() => setConfirmStopOpen(false)}
        footer={
          <>
            <Button variant="outlined" color="secondary" onClick={() => setConfirmStopOpen(false)}>
              取消
            </Button>
            <Button
              variant="contained"
              color="error"
              onClick={() => {
                setConfirmStopOpen(false)
                void handlePowerAction('stop')
              }}
            >
              确认强制断电
            </Button>
          </>
        }
      >
        <Typography variant="body2">
          强制断电相当于直接切断虚拟机电源，可能导致来宾内存中未刷盘的数据丢失。如果来宾支持 ACPI，建议优先使用「正常关机 (shutdown)」。
        </Typography>
      </Modal>

      <Modal
        open={confirmDeleteOpen}
        title="确认删除虚拟机"
        onClose={() => setConfirmDeleteOpen(false)}
        footer={
          <>
            <Button
              variant="outlined"
              color="secondary"
              onClick={() => setConfirmDeleteOpen(false)}
            >
              取消
            </Button>
            <Button variant="contained" color="error" onClick={() => void handleDelete()}>
              确认删除
            </Button>
          </>
        }
      >
        <Typography variant="body2">
          将强制关闭并删除虚拟机 <strong>{server.name}</strong> 的系统盘。独立数据卷会解除关联并继续保留在项目中。若虚拟机仍绑定浮动 IP 或处于迁移/快照保护中，服务端会返回 409。
        </Typography>
      </Modal>

      <Modal
        open={snapshotModalOpen}
        title="创建系统盘快照"
        onClose={() => setSnapshotModalOpen(false)}
      >
        <Box component="form" onSubmit={handleCreateSnapshot}>
          <Stack spacing={2}>
            <TextField
              id="snap-name"
              label="新镜像名称"
              value={snapshotName}
              onChange={(e) => setSnapshotName(e.target.value)}
              placeholder="例如 before-upgrade"
              required
            />
            <TextField
              id="snap-format"
              select
              label="封装格式"
              value={snapshotFormat}
              onChange={(e) => setSnapshotFormat(e.target.value as DiskFormat)}
              slotProps={{ inputLabel: { shrink: true } }}
            >
              {diskFormats.map((f) => (
                <MenuItem key={f} value={f}>
                  {f.toUpperCase()}
                </MenuItem>
              ))}
            </TextField>
            <Typography variant="body2" color="text.secondary">
              快照仅复制系统盘为独立镜像，转换期间源虚拟机将受保护，禁止启动、删除或迁移。
            </Typography>
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button
                variant="outlined"
                color="secondary"
                onClick={() => setSnapshotModalOpen(false)}
              >
                取消
              </Button>
              <Button type="submit" variant="contained">
                开始快照
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>

      <Modal
        open={sgModalOpen}
        title="整体替换虚拟机安全组"
        onClose={() => setSgModalOpen(false)}
      >
        <Box component="form" onSubmit={handleSaveSecurityGroups}>
          <Stack spacing={2}>
            <Typography variant="body2" color="text.secondary">
              将提交完整安全组 ID 列表，传空列表会解除全部组级过滤；绑定空规则组会阻止普通新连接。
            </Typography>
            {securityGroups.filter((g) => g.status === 'ready').length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                当前项目没有就绪的安全组。
              </Typography>
            ) : (
              <FormGroup row>
                {securityGroups
                  .filter((g) => g.status === 'ready')
                  .map((sg) => (
                    <FormControlLabel
                      key={sg.id}
                      control={
                        <Checkbox
                          size="small"
                          checked={sgSelection.includes(sg.id)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSgSelection((prev) => [...prev, sg.id])
                            } else {
                              setSgSelection((prev) => prev.filter((id) => id !== sg.id))
                            }
                          }}
                        />
                      }
                      label={sg.name}
                    />
                  ))}
              </FormGroup>
            )}
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setSgModalOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={sgBusy}>
                {sgBusy ? '提交中…' : '保存安全组绑定'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}
