import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Link as MuiLink,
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
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined'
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

export function VolumesPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:volumes`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: volumes,
    loading,
    error,
    reload,
    setData: setVolumes,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'volumes', signal),
    { enabled: Boolean(token && projectId) },
  )

  const { data: servers } = useScopedQuery<Resource[]>(
    `${scopeKey}:servers`,
    (signal) => api.listResources(token!, projectId, 'servers', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [diskGiB, setDiskGiB] = useState(20)
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (volumes ?? []).some((v) => v.status === 'pending'),
    [volumes],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'volumes', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setVolumes(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setVolumes])

  const attachedServerMap = useMemo(() => {
    const map = new Map<string, Resource>()
    for (const s of servers ?? []) {
      for (const vid of s.spec.volume_ids ?? []) {
        map.set(vid, s)
      }
      if (s.change_volume_id) {
        map.set(s.change_volume_id, s)
      }
    }
    return map
  }, [servers])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    if (!name.trim()) {
      setFormError('请输入数据卷名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createResource(token, projectId, 'volumes', {
        name: name.trim(),
        spec: { disk_gib: Number(diskGiB) },
      })
      pushToast({ kind: 'info', title: `已提交创建数据卷: ${created.name}` })
      setName('')
      setCreateOpen(false)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (vol: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(vol.id)
    try {
      await api.deleteResource(token, projectId, 'volumes', vol.id)
      pushToast({ kind: 'info', title: `已提交删除数据卷: ${vol.name}` })
      const reqScope = scopeKey
      const poll = async () => {
        if (activeScopeRef.current !== reqScope) return
        try {
          await api.getResource(token, projectId, 'volumes', vol.id)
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
      pushToast({ kind: 'error', title: '删除数据卷失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (vol: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(vol.id)
    try {
      await api.retryResource(token, projectId, 'volumes', vol.id)
      pushToast({ kind: 'info', title: `已重试任务: ${vol.name}` })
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
        title="持久化数据卷"
        subtitle="可在创建虚拟机时挂载，或在虚拟机关机状态下挂载 / 卸载。删除虚拟机后数据卷继续保留。"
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
              创建数据卷
            </Button>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !volumes ? (
        <LoadingState message="正在读取项目数据卷…" />
      ) : !volumes || volumes.length === 0 ? (
        <EmptyState
          title="该项目下暂无数据卷"
          description="可创建 1–65536 GiB 持久块存储卷并挂载给虚拟机。"
          action={
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => setCreateOpen(true)}
            >
              创建数据卷
            </Button>
          }
        />
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" sx={{ minWidth: 740 }}>
            <TableHead>
              <TableRow>
                <TableCell>名称 / ID</TableCell>
                <TableCell>状态</TableCell>
                <TableCell>容量</TableCell>
                <TableCell>挂载虚拟机</TableCell>
                <TableCell>创建时间</TableCell>
                <TableCell align="right">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {volumes.map((vol) => {
                const srv = attachedServerMap.get(vol.id)
                return (
                  <TableRow key={vol.id} hover>
                    <TableCell>
                      <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                        <StorageOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>
                          {vol.name}
                        </Typography>
                      </Stack>
                      <code className="mono-id">{vol.id}</code>
                    </TableCell>
                    <TableCell>
                      <ResourceStatusBadge status={vol.status} operation={vol.operation} />
                      {vol.error && (
                        <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5 }}>
                          {vol.error}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{vol.spec.disk_gib} GiB</TableCell>
                    <TableCell>
                      {srv ? (
                        <MuiLink
                          component={Link}
                          to={`/projects/${encodeURIComponent(projectId)}/servers/${encodeURIComponent(srv.id)}`}
                          underline="hover"
                        >
                          {srv.name}
                        </MuiLink>
                      ) : (
                        <Typography variant="body2" color="text.secondary">
                          未挂载
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Typography variant="body2" color="text.secondary">
                        {formatTime(vol.created_at)}
                      </Typography>
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                        {vol.status === 'error' && (
                          <Button
                            size="small"
                            variant="outlined"
                            color="warning"
                            startIcon={<ReplayIcon fontSize="small" />}
                            disabled={busyId === vol.id}
                            onClick={() => void handleRetry(vol)}
                          >
                            重试
                          </Button>
                        )}
                        <Button
                          size="small"
                          variant="outlined"
                          color="error"
                          startIcon={<DeleteOutlineIcon fontSize="small" />}
                          disabled={busyId === vol.id}
                          onClick={() => void handleDelete(vol)}
                        >
                          删除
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

      <Modal open={createOpen} title="创建持久化数据卷" onClose={() => setCreateOpen(false)}>
        <Box component="form" onSubmit={handleCreate}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <TextField
              id="vol-name"
              label="卷名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 data-disk"
              required
            />
            <TextField
              id="vol-size"
              label="容量 GiB (1–65536)"
              type="number"
              slotProps={{ htmlInput: { min: 1, max: 65536 } }}
              value={diskGiB}
              onChange={(e) => setDiskGiB(Number(e.target.value))}
              required
            />
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '提交中…' : '创建数据卷'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}
