import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  Box,
  Button,
  Chip,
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
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined'
import LinkIcon from '@mui/icons-material/Link'
import LinkOffIcon from '@mui/icons-material/LinkOff'
import PublicOutlinedIcon from '@mui/icons-material/PublicOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { Resource } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatTime } from '../utils/format'

export function FloatingIPsPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:floating-ips`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: fips,
    loading,
    error,
    reload,
    setData: setFips,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'floating-ips', signal),
    { enabled: Boolean(token && projectId) },
  )

  const { data: servers } = useScopedQuery<Resource[]>(
    `${scopeKey}:servers`,
    (signal) => api.listResources(token!, projectId, 'servers', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [allocOpen, setAllocOpen] = useState(false)
  const [allocName, setAllocName] = useState('')
  const [bindTarget, setBindTarget] = useState<Resource | null>(null)
  const [selectedServerId, setSelectedServerId] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (fips ?? []).some((f) => f.status === 'pending'),
    [fips],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'floating-ips', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setFips(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setFips])

  const bindableServers = useMemo(() => {
    const boundServerIds = new Set(
      (fips ?? []).map((f) => f.floating_ip?.server_id).filter(Boolean),
    )
    return (servers ?? []).filter(
      (s) => s.status === 'ready' && Boolean(s.port) && !boundServerIds.has(s.id),
    )
  }, [servers, fips])

  const handleAllocate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    setSubmitting(true)
    try {
      const created = await api.allocateFloatingIP(token, projectId, allocName)
      pushToast({
        kind: 'success',
        title: `已分配浮动 IP: ${created.floating_ip?.address}`,
      })
      setAllocOpen(false)
      setAllocName('')
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '分配浮动 IP 失败', detail: formatApiError(err) })
    } finally {
      setSubmitting(false)
    }
  }

  const handleBind = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !bindTarget || !selectedServerId || submitting) return
    setSubmitting(true)
    try {
      await api.bindFloatingIP(token, projectId, bindTarget.id, selectedServerId)
      pushToast({
        kind: 'info',
        title: `已提交绑定请求: ${bindTarget.floating_ip?.address}`,
      })
      setBindTarget(null)
      setSelectedServerId('')
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '绑定浮动 IP 失败', detail: formatApiError(err) })
    } finally {
      setSubmitting(false)
    }
  }

  const handleUnbind = async (fip: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(fip.id)
    try {
      await api.unbindFloatingIP(token, projectId, fip.id)
      pushToast({
        kind: 'info',
        title: `已提交解绑请求: ${fip.floating_ip?.address}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '解绑失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRelease = async (fip: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(fip.id)
    try {
      await api.releaseFloatingIP(token, projectId, fip.id)
      pushToast({
        kind: 'success',
        title: `已释放浮动 IP: ${fip.floating_ip?.address}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '释放失败', detail: formatApiError(err) })
      void reload()
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (fip: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(fip.id)
    try {
      await api.retryResource(token, projectId, 'floating-ips', fip.id)
      pushToast({ kind: 'info', title: `已重试操作: ${fip.floating_ip?.address}` })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '重试失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Box>
      <PageHeader
        title="浮动 IPv4 管理"
        subtitle="分配后未绑定地址也计入项目配额；释放前必须先解绑。每台就绪 OVN 虚拟机至多绑定一个浮动 IP。"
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
              onClick={() => setAllocOpen(true)}
            >
              分配浮动 IP
            </Button>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !fips ? (
        <LoadingState message="正在读取项目浮动 IP…" />
      ) : !fips || fips.length === 0 ? (
        <EmptyState
          title="该项目下暂无浮动 IP"
          description="分配外部 IPv4 地址后，可将其绑定到同项目的就绪 OVN 虚拟机。"
          action={
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => setAllocOpen(true)}
            >
              分配浮动 IP
            </Button>
          }
        />
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" sx={{ minWidth: 780 }}>
            <TableHead>
              <TableRow>
                <TableCell>名称 / ID</TableCell>
                <TableCell>外部 IPv4</TableCell>
                <TableCell>状态</TableCell>
                <TableCell>绑定虚拟机</TableCell>
                <TableCell>创建时间</TableCell>
                <TableCell align="right">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {fips.map((fip) => {
                const boundId = fip.floating_ip?.server_id
                const boundServer = (servers ?? []).find((s) => s.id === boundId)
                return (
                  <TableRow key={fip.id} hover>
                    <TableCell>
                      <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                        <PublicOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>
                          {fip.name}
                        </Typography>
                      </Stack>
                      <code className="mono-id">{fip.id}</code>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Chip
                        size="small"
                        variant="outlined"
                        color="primary"
                        label={fip.floating_ip?.address || '—'}
                        sx={{ fontFamily: 'monospace', height: 24 }}
                      />
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <ResourceStatusBadge status={fip.status} operation={fip.operation} />
                      {fip.error && (
                        <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5, whiteSpace: 'normal', maxWidth: 220 }}>
                          {fip.error}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell>
                      {boundId ? (
                        <MuiLink
                          component={Link}
                          to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(boundId)}`}
                          underline="hover"
                        >
                          {boundServer ? `${boundServer.name} (${boundServer.port?.ipv4})` : boundId}
                        </MuiLink>
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          未绑定
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Typography variant="body2" color="text.secondary">
                        {formatTime(fip.created_at)}
                      </Typography>
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                        {fip.status === 'ready' && !boundId && (
                          <Button
                            size="small"
                            variant="contained"
                            startIcon={<LinkIcon fontSize="small" />}
                            onClick={() => {
                              setBindTarget(fip)
                              setSelectedServerId(bindableServers[0]?.id ?? '')
                            }}
                          >
                            绑定 VM
                          </Button>
                        )}
                        {fip.status === 'ready' && boundId && (
                          <Button
                            size="small"
                            variant="outlined"
                            color="secondary"
                            startIcon={<LinkOffIcon fontSize="small" />}
                            disabled={busyId === fip.id}
                            onClick={() => void handleUnbind(fip)}
                          >
                            解绑
                          </Button>
                        )}
                        {fip.status === 'error' && (
                          <Button
                            size="small"
                            variant="outlined"
                            color="warning"
                            startIcon={<ReplayIcon fontSize="small" />}
                            disabled={busyId === fip.id}
                            onClick={() => void handleRetry(fip)}
                          >
                            重试
                          </Button>
                        )}
                        <Button
                          size="small"
                          variant="outlined"
                          color="error"
                          startIcon={<DeleteOutlineIcon fontSize="small" />}
                          disabled={busyId === fip.id || fip.status === 'pending'}
                          onClick={() => void handleRelease(fip)}
                          title={boundId ? '释放前须先解绑（否则服务端返回 409）' : '释放地址'}
                        >
                          释放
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

      <Modal open={allocOpen} title="分配浮动 IPv4" onClose={() => setAllocOpen(false)}>
        <Box component="form" onSubmit={handleAllocate}>
          <Stack spacing={2}>
            <TextField
              id="fip-name"
              label="名称（可选）"
              value={allocName}
              onChange={(e) => setAllocName(e.target.value)}
              placeholder="例如 web-public"
            />
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setAllocOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '分配中…' : '分配地址'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>

      <Modal
        open={Boolean(bindTarget)}
        title={`绑定浮动 IP: ${bindTarget?.floating_ip?.address ?? ''}`}
        onClose={() => setBindTarget(null)}
      >
        <Box component="form" onSubmit={handleBind}>
          <Stack spacing={2}>
            <TextField
              id="fip-vm-select"
              select
              label="选择就绪 OVN 虚拟机"
              value={selectedServerId}
              onChange={(e) => setSelectedServerId(e.target.value)}
              slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
              required
            >
              {bindableServers.length === 0 && (
                <MenuItem value="">无可用的未绑定就绪 OVN 虚拟机</MenuItem>
              )}
              {bindableServers.map((s) => (
                <MenuItem key={s.id} value={s.id}>
                  {s.name} ({s.port?.ipv4})
                </MenuItem>
              ))}
            </TextField>
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setBindTarget(null)}>
                取消
              </Button>
              <Button
                type="submit"
                variant="contained"
                disabled={submitting || !selectedServerId}
              >
                {submitting ? '提交中…' : '确认绑定'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}
