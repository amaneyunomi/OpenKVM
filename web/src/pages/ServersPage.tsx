import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Checkbox,
  FormControlLabel,
  FormGroup,
  FormLabel,
  Grid,
  Link as MuiLink,
  MenuItem,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material'
import AddIcon from '@mui/icons-material/Add'
import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined'
import PlayArrowIcon from '@mui/icons-material/PlayArrow'
import PowerSettingsNewIcon from '@mui/icons-material/PowerSettingsNew'
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import { api } from '../api/endpoints'
import { formatApiError, isAbortError } from '../api/client'
import { serverOwnerNode, type PowerAction, type Resource, type ServerCreateSpec } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { PowerStateBadge, ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatBytes, formatMiB, formatMiBCompact, formatTime } from '../utils/format'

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

  const readyIdsKey = useMemo(
    () =>
      (servers ?? [])
        .filter((s) => s.status === 'ready' && (!s.project_id || s.project_id === projectId))
        .map((s) => s.id)
        .join(','),
    [servers, projectId],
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
    <Box>
      <PageHeader
        title={`虚拟机列表${project ? ` · ${project.name}` : ''}`}
        subtitle="资源状态 (status) 与 libvirt 实时电源状态 (runtime.power_state) 分别展示。"
        actions={
          <>
            <Button
              variant="outlined"
              color="secondary"
              startIcon={<RefreshIcon className={loading ? 'spin' : ''} />}
              onClick={() => void reload()}
              disabled={loading}
            >
              刷新
            </Button>
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => setCreateOpen(true)}
            >
              创建虚拟机
            </Button>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !servers ? (
        <LoadingState message="正在读取项目虚拟机列表…" />
      ) : !servers || servers.length === 0 ? (
        <EmptyState
          title="该项目下暂无虚拟机"
          description="可先上传磁盘镜像或 ISO 并创建网络，然后创建第一台 KVM 虚拟机。"
          action={
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => setCreateOpen(true)}
            >
              创建虚拟机
            </Button>
          }
        />
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" sx={{ minWidth: 760 }}>
            <TableHead>
              <TableRow>
                <TableCell>名称 / ID</TableCell>
                <TableCell>资源状态</TableCell>
                <TableCell title="runtime.power_state">运行态</TableCell>
                <TableCell>规格</TableCell>
                <TableCell>节点</TableCell>
                <TableCell>网络端口</TableCell>
                <TableCell>创建时间</TableCell>
                <TableCell align="right">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {servers.map((vm) => {
                const rt = runtimes[vm.id]
                const isReady = vm.status === 'ready'
                const busy = Boolean(busyActions[vm.id])
                return (
                  <TableRow key={vm.id} hover>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <MuiLink
                        component={Link}
                        to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(vm.id)}`}
                        underline="hover"
                        sx={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 0.75,
                          fontWeight: 600,
                        }}
                      >
                        <DnsOutlinedIcon sx={{ fontSize: 16 }} />
                        <span>{vm.name}</span>
                      </MuiLink>
                      <Box>
                        <code className="mono-id mono-ellipsis" title={vm.id}>
                          {vm.id}
                        </code>
                      </Box>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <ResourceStatusBadge status={vm.status} operation={vm.operation} />
                      {vm.status === 'error' && vm.error && (
                        <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5, whiteSpace: 'normal', maxWidth: 220 }}>
                          {vm.error}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      {isReady ? (
                        <PowerStateBadge
                          powerState={rt?.powerState}
                          loading={rt?.loading}
                          confirming={rt?.confirming}
                          error={rt?.error}
                        />
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          待资源就绪
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }} title={formatMiB(vm.spec.memory_mib)}>
                      <Stack spacing={0.25}>
                        <Typography variant="body2">
                          {vm.spec.vcpus}C · {formatMiBCompact(vm.spec.memory_mib)}
                        </Typography>
                        <Typography variant="caption" color="text.secondary">
                          {vm.spec.disk_gib} GiB 系统盘
                        </Typography>
                      </Stack>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <code className="mono-id">{serverOwnerNode(vm)}</code>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      {vm.port ? (
                        <Stack spacing={0.25}>
                          <code className="mono-id">{vm.port.ipv4}</code>
                          <code className="mono-id">{vm.port.mac}</code>
                        </Stack>
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          NAT / 动态
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell sx={{ minWidth: 86 }}>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.35 }}>
                        {formatTime(vm.created_at)}
                      </Typography>
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                        {isReady && (
                          <>
                            <Button
                              size="small"
                              variant="outlined"
                              color="success"
                              startIcon={<PlayArrowIcon fontSize="small" />}
                              disabled={busy || rt?.powerState === 'running'}
                              onClick={() => void handleQuickPower(vm, 'start')}
                              title="启动虚拟机 (actions/start)"
                            >
                              启动
                            </Button>
                            <Button
                              size="small"
                              variant="outlined"
                              color="secondary"
                              startIcon={<PowerSettingsNewIcon fontSize="small" />}
                              disabled={busy || rt?.powerState === 'shut off'}
                              onClick={() => void handleQuickPower(vm, 'shutdown')}
                              title="正常关机 (actions/shutdown)"
                            >
                              正常关机
                            </Button>
                          </>
                        )}
                        {vm.status === 'error' && (
                          <Button
                            size="small"
                            variant="outlined"
                            color="warning"
                            startIcon={<ReplayIcon fontSize="small" />}
                            disabled={busy}
                            onClick={() => void handleRetry(vm)}
                          >
                            重试
                          </Button>
                        )}
                        <Button
                          component={Link}
                          to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(vm.id)}`}
                          size="small"
                          variant="outlined"
                          color="secondary"
                        >
                          详情
                        </Button>
                      </Stack>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </TableContainer>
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
    </Box>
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
        <Box component="form" onSubmit={handleSubmit}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}

            <Grid container spacing={2}>
              <Grid size={{ xs: 12, sm: 6 }}>
                <TextField
                  id="vm-name"
                  label="虚拟机名称"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 web-01"
                  required
                />
              </Grid>

              <Grid size={{ xs: 12, sm: 6 }}>
                <TextField
                  id="vm-image"
                  select
                  label="就绪镜像"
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
                  slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                  helperText={
                    selectedImage?.spec.image_format === 'iso'
                      ? '将在空系统盘上安装。创建后打开虚拟机详情中的 noVNC 控制台。'
                      : undefined
                  }
                  required
                >
                  {images.length === 0 && <MenuItem value="">无就绪镜像</MenuItem>}
                  {images.map((img) => (
                    <MenuItem key={img.id} value={img.id}>
                      {img.name} ({(img.spec.image_format || 'raw').toUpperCase()}, {formatBytes(img.spec.size_bytes)})
                    </MenuItem>
                  ))}
                </TextField>
              </Grid>

              <Grid size={{ xs: 12, sm: 6 }}>
                <TextField
                  id="vm-network"
                  select
                  label="就绪网络"
                  value={networkId}
                  onChange={(e) => setNetworkId(e.target.value)}
                  slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                  required
                >
                  {networks.length === 0 && <MenuItem value="">无就绪网络</MenuItem>}
                  {networks.map((net) => (
                    <MenuItem key={net.id} value={net.id}>
                      {net.name} ({net.spec.network_mode || 'nat'} · {net.cidr || '—'})
                    </MenuItem>
                  ))}
                </TextField>
              </Grid>

              <Grid size={{ xs: 12, sm: 6 }}>
                <TextField
                  id="vm-vcpus"
                  label="vCPU (1–256)"
                  type="number"
                  slotProps={{ htmlInput: { min: 1, max: 256 } }}
                  value={vcpus}
                  onChange={(e) => setVcpus(Number(e.target.value))}
                  required
                />
              </Grid>

              <Grid size={{ xs: 12, sm: 6 }}>
                <TextField
                  id="vm-memory"
                  label="内存 MiB (128–4194304)"
                  type="number"
                  slotProps={{ htmlInput: { min: 128, max: 4194304, step: 128 } }}
                  value={memoryMiB}
                  onChange={(e) => setMemoryMiB(Number(e.target.value))}
                  required
                />
              </Grid>

              <Grid size={{ xs: 12, sm: 6 }}>
                <TextField
                  id="vm-disk"
                  label={`系统盘 GiB (至少 ${minRequiredDiskGiB} GiB)`}
                  type="number"
                  slotProps={{ htmlInput: { min: minRequiredDiskGiB, max: 65536 } }}
                  value={diskGiB}
                  onChange={(e) => setDiskGiB(Number(e.target.value))}
                  required
                />
              </Grid>
            </Grid>

            <TextField
              id="vm-ssh"
              label="SSH 公钥（可选，注入 cloud-init NoCloud 种子盘）"
              multiline
              rows={2}
              value={sshPublicKey}
              onChange={(e) => setSshPublicKey(e.target.value)}
              placeholder="ssh-ed25519 AAAA... user@host"
            />

            {volumes.length > 0 && (
              <Box>
                <FormLabel component="legend" sx={{ fontSize: '0.82rem', mb: 0.5 }}>
                  挂载数据卷（可选，最多 24 个）
                </FormLabel>
                <FormGroup row>
                  {volumes.map((v) => (
                    <FormControlLabel
                      key={v.id}
                      control={
                        <Checkbox
                          size="small"
                          checked={selectedVolumes.includes(v.id)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedVolumes((prev) => [...prev, v.id])
                            } else {
                              setSelectedVolumes((prev) => prev.filter((id) => id !== v.id))
                            }
                          }}
                        />
                      }
                      label={`${v.name} (${v.spec.disk_gib} GiB)`}
                    />
                  ))}
                </FormGroup>
              </Box>
            )}

            {isOVNNetwork && securityGroups.length > 0 && (
              <Box>
                <FormLabel component="legend" sx={{ fontSize: '0.82rem', mb: 0.5 }}>
                  绑定安全组（OVN 网络可选）
                </FormLabel>
                <FormGroup row>
                  {securityGroups.map((sg) => (
                    <FormControlLabel
                      key={sg.id}
                      control={
                        <Checkbox
                          size="small"
                          checked={selectedGroups.includes(sg.id)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedGroups((prev) => [...prev, sg.id])
                            } else {
                              setSelectedGroups((prev) => prev.filter((id) => id !== sg.id))
                            }
                          }}
                        />
                      }
                      label={sg.name}
                    />
                  ))}
                </FormGroup>
              </Box>
            )}

            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={onClose}>
                取消
              </Button>
              <Button
                type="submit"
                variant="contained"
                disabled={submitting || images.length === 0 || networks.length === 0}
              >
                {submitting ? '正在提交…' : '创建虚拟机'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      )}
    </Modal>
  )
}
