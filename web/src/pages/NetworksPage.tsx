import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Chip,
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
import HubOutlinedIcon from '@mui/icons-material/HubOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import { api } from '../api/endpoints'
import { ApiError, formatApiError } from '../api/client'
import type { Resource } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatTime } from '../utils/format'

export function NetworksPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:networks`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: networks,
    loading,
    error,
    reload,
    setData: setNetworks,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'networks', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [mode, setMode] = useState<'default' | 'ovn' | 'nat'>('default')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (networks ?? []).some((n) => n.status === 'pending'),
    [networks],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'networks', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setNetworks(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setNetworks])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    if (!name.trim()) {
      setFormError('请输入网络名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createResource(token, projectId, 'networks', {
        name: name.trim(),
        spec: mode === 'default' ? undefined : { network_mode: mode },
      })
      pushToast({
        kind: 'info',
        title: `已提交创建网络: ${created.name}`,
        detail: created.cidr ? `分配子网: ${created.cidr}` : undefined,
      })
      setName('')
      setCreateOpen(false)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (net: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(net.id)
    try {
      await api.deleteResource(token, projectId, 'networks', net.id)
      pushToast({ kind: 'info', title: `已提交删除网络: ${net.name}` })
      const reqScope = scopeKey
      const poll = async () => {
        if (activeScopeRef.current !== reqScope) return
        try {
          await api.getResource(token, projectId, 'networks', net.id)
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
      pushToast({ kind: 'error', title: '删除网络失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (net: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(net.id)
    try {
      await api.retryResource(token, projectId, 'networks', net.id)
      pushToast({ kind: 'info', title: `已重试网络操作: ${net.name}` })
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
        title="项目网络"
        subtitle="控制端配置了 OVN 北向库时默认创建跨节点 OVN 网络，也可显式指定节点本地 NAT 网络。"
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
              创建网络
            </Button>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !networks ? (
        <LoadingState message="正在读取项目网络…" />
      ) : !networks || networks.length === 0 ? (
        <EmptyState
          title="该项目下暂无网络"
          description="创建网络并等待其变为 ready 后即可创建虚拟机。"
          action={
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => setCreateOpen(true)}
            >
              创建网络
            </Button>
          }
        />
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" sx={{ minWidth: 820 }}>
            <TableHead>
              <TableRow>
                <TableCell>名称 / ID</TableCell>
                <TableCell>状态</TableCell>
                <TableCell>模式</TableCell>
                <TableCell>分配子网 (CIDR)</TableCell>
                <TableCell>节点副本 (network_nodes)</TableCell>
                <TableCell>路由器上联 IP</TableCell>
                <TableCell>创建时间</TableCell>
                <TableCell align="right">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {networks.map((net) => (
                <TableRow key={net.id} hover>
                  <TableCell>
                    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                      <HubOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {net.name}
                      </Typography>
                    </Stack>
                    <code className="mono-id">{net.id}</code>
                  </TableCell>
                  <TableCell>
                    <ResourceStatusBadge status={net.status} operation={net.operation} />
                    {net.error && (
                      <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5 }}>
                        {net.error}
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell>
                    <Chip
                      size="small"
                      variant="outlined"
                      label={(net.spec.network_mode || 'nat').toUpperCase()}
                      sx={{ height: 22, fontSize: '0.72rem' }}
                    />
                  </TableCell>
                  <TableCell>
                    <code className="mono-id">{net.cidr || '—'}</code>
                  </TableCell>
                  <TableCell>
                    {net.network_nodes === undefined ? (
                      <code className="mono-id">{net.node_id || 'local'}</code>
                    ) : net.network_nodes.length === 0 ? (
                      <Typography variant="body2" color="text.secondary">
                        [] (待按需重建)
                      </Typography>
                    ) : (
                      <code className="mono-id">{net.network_nodes.join(', ')}</code>
                    )}
                  </TableCell>
                  <TableCell>
                    <code className="mono-id">{net.uplink_ipv4 || '—'}</code>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Typography variant="body2" color="text.secondary">
                      {formatTime(net.created_at)}
                    </Typography>
                  </TableCell>
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                    <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                      {net.status === 'error' && (
                        <Button
                          size="small"
                          variant="outlined"
                          color="warning"
                          startIcon={<ReplayIcon fontSize="small" />}
                          disabled={busyId === net.id}
                          onClick={() => void handleRetry(net)}
                        >
                          重试
                        </Button>
                      )}
                      <Button
                        size="small"
                        variant="outlined"
                        color="error"
                        startIcon={<DeleteOutlineIcon fontSize="small" />}
                        disabled={busyId === net.id}
                        onClick={() => void handleDelete(net)}
                      >
                        删除
                      </Button>
                    </Stack>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <Modal open={createOpen} title="创建项目网络" onClose={() => setCreateOpen(false)}>
        <Box component="form" onSubmit={handleCreate}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <TextField
              id="net-name"
              label="网络名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 private"
              required
            />
            <TextField
              id="net-mode"
              select
              label="网络模式 (spec.network_mode)"
              value={mode}
              onChange={(e) => setMode(e.target.value as 'default' | 'ovn' | 'nat')}
              slotProps={{ inputLabel: { shrink: true } }}
            >
              <MenuItem value="default">由控制端决定（配置 OVN 时默认 OVN）</MenuItem>
              <MenuItem value="ovn">OVN 跨宿主机逻辑网络 (ovn)</MenuItem>
              <MenuItem value="nat">节点本地 libvirt NAT 网络 (nat)</MenuItem>
            </TextField>
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '提交中…' : '创建网络'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}
