import React, { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Grid,
  LinearProgress,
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
import AssessmentOutlinedIcon from '@mui/icons-material/AssessmentOutlined'
import PeopleOutlineIcon from '@mui/icons-material/PeopleOutlined'
import PersonAddOutlinedIcon from '@mui/icons-material/PersonAddOutlined'
import PersonRemoveOutlinedIcon from '@mui/icons-material/PersonRemoveOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import SaveOutlinedIcon from '@mui/icons-material/SaveOutlined'
import { api } from '../api/endpoints'
import { formatApiError, isAbortError } from '../api/client'
import type { Quota, QuotaResponse, User } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ErrorBanner, LoadingState } from '../components/EmptyState'
import { PageHeader } from '../components/PageHeader'
import { formatMiB } from '../utils/format'

const QUOTA_LABELS: { key: keyof Quota; label: string; unit?: string }[] = [
  { key: 'servers', label: '虚拟机数量', unit: '台' },
  { key: 'vcpus', label: 'vCPU 总核数', unit: '核' },
  { key: 'memory_mib', label: '内存容量', unit: 'MiB' },
  { key: 'disk_gib', label: '逻辑磁盘总量', unit: 'GiB' },
  { key: 'networks', label: '网络数量', unit: '个' },
  { key: 'images', label: '镜像数量', unit: '个' },
  { key: 'volumes', label: '数据卷数量', unit: '个' },
  { key: 'floating_ips', label: '浮动 IP 数量', unit: '个' },
]

export function ProjectOverviewPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token, user, projects, refreshProjects } = useAuth()
  const { pushToast } = useToast()

  const project = projects.find((p) => p.id === projectId)
  const scopeKey = `${token || ''}:${projectId}:overview`

  const {
    data: quotaData,
    loading,
    error,
    reload,
    setData: setQuotaData,
  } = useScopedQuery<QuotaResponse>(
    scopeKey,
    (signal) => api.getQuota(token!, projectId, signal),
    { enabled: Boolean(token && projectId) },
  )

  const [allUsers, setAllUsers] = useState<User[]>([])
  const [editingQuota, setEditingQuota] = useState<Quota | null>(null)
  const [savingQuota, setSavingQuota] = useState(false)
  const [selectedUserId, setSelectedUserId] = useState('')
  const [memberBusy, setMemberBusy] = useState(false)

  useEffect(() => {
    if (quotaData?.limit) {
      setEditingQuota({ ...quotaData.limit })
    }
  }, [quotaData])

  useEffect(() => {
    if (!user?.admin || !token) {
      setAllUsers([])
      return
    }
    const controller = new AbortController()
    api
      .listUsers(token, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setAllUsers(list)
      })
      .catch((err) => {
        if (!isAbortError(err)) {
          // ignore
        }
      })
    return () => controller.abort()
  }, [user?.admin, token])

  const handleSaveQuota = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !editingQuota || savingQuota) return
    setSavingQuota(true)
    try {
      const updated = await api.updateQuota(token, projectId, editingQuota)
      setQuotaData(updated)
      await refreshProjects()
      pushToast({ kind: 'success', title: '项目配额已更新' })
    } catch (err) {
      pushToast({ kind: 'error', title: '更新配额失败', detail: formatApiError(err) })
    } finally {
      setSavingQuota(false)
    }
  }

  const handleAddMember = async () => {
    if (!token || !projectId || !selectedUserId || memberBusy) return
    setMemberBusy(true)
    try {
      await api.addProjectMember(token, projectId, selectedUserId)
      await refreshProjects()
      setSelectedUserId('')
      pushToast({ kind: 'success', title: '已添加项目成员' })
    } catch (err) {
      pushToast({ kind: 'error', title: '添加成员失败', detail: formatApiError(err) })
    } finally {
      setMemberBusy(false)
    }
  }

  const handleRemoveMember = async (uid: string) => {
    if (!token || !projectId || memberBusy) return
    setMemberBusy(true)
    try {
      await api.removeProjectMember(token, projectId, uid)
      await refreshProjects()
      pushToast({ kind: 'info', title: '已移除项目成员' })
    } catch (err) {
      pushToast({ kind: 'error', title: '移除成员失败', detail: formatApiError(err) })
    } finally {
      setMemberBusy(false)
    }
  }

  const memberIds = Object.keys(project?.members || {})
  const nonMembers = allUsers.filter((u) => !project?.members?.[u.id])

  return (
    <Box>
      <PageHeader
        title={`项目概览与配额${project ? ` · ${project.name}` : ''}`}
        subtitle="配额按逻辑容量预留，包括虚拟机系统盘、独立数据卷、按 GiB 向上取整的镜像及未绑定浮动 IP。"
        actions={
          <Button
            variant="outlined"
            color="secondary"
            startIcon={<RefreshIcon className={loading ? 'spin' : ''} />}
            onClick={() => void reload()}
            disabled={loading}
          >
            刷新
          </Button>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      <Stack spacing={2.5}>
        {loading && !quotaData ? (
          <LoadingState message="正在读取项目配额用量…" />
        ) : quotaData ? (
          <Card>
            <CardContent>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                <AssessmentOutlinedIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  配额用量 (used / limit)
                </Typography>
              </Stack>

              <Grid container spacing={2}>
                {QUOTA_LABELS.map(({ key, label, unit }) => {
                  const used = quotaData.used[key]
                  const limit = quotaData.limit[key]
                  const pct =
                    limit > 0
                      ? Math.min(100, Math.round((used / limit) * 100))
                      : used > 0
                        ? 100
                        : 0
                  return (
                    <Grid key={key} size={{ xs: 12, sm: 6, lg: 3 }}>
                      <Paper variant="outlined" sx={{ p: 1.75, bgcolor: '#f8fafc' }}>
                        <Stack
                          direction="row"
                          sx={{ justifyContent: "space-between", alignItems: "baseline", mb: 1 }}
                        >
                          <Typography variant="body2" sx={{ fontWeight: 500 }}>
                            {label}
                          </Typography>
                          <Typography variant="body2">
                            <strong>{used}</strong> / {limit} {unit}
                          </Typography>
                        </Stack>
                        <LinearProgress
                          variant="determinate"
                          value={pct}
                          color={pct >= 90 ? 'error' : 'primary'}
                          sx={{ height: 7, borderRadius: 4 }}
                        />
                        {key === 'memory_mib' && (
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ display: 'block', mt: 0.75 }}
                          >
                            {formatMiB(used)} / {formatMiB(limit)}
                          </Typography>
                        )}
                      </Paper>
                    </Grid>
                  )
                })}
              </Grid>
            </CardContent>
          </Card>
        ) : null}

        {user?.admin && editingQuota && (
          <Card>
            <CardContent>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                <SaveOutlinedIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  调整项目配额 (管理员)
                </Typography>
              </Stack>
              <Box component="form" onSubmit={handleSaveQuota}>
                <Grid container spacing={2}>
                  {QUOTA_LABELS.map(({ key, label }) => (
                    <Grid key={key} size={{ xs: 12, sm: 6, md: 3 }}>
                      <TextField
                        id={`quota-${key}`}
                        label={label}
                        type="number"
                        slotProps={{ htmlInput: { min: 0 } }}
                        value={editingQuota[key]}
                        onChange={(e) =>
                          setEditingQuota((prev) =>
                            prev ? { ...prev, [key]: Math.max(0, Number(e.target.value)) } : prev,
                          )
                        }
                        required
                      />
                    </Grid>
                  ))}
                </Grid>
                <Stack direction="row" sx={{ justifyContent: "flex-end", mt: 2 }}>
                  <Button type="submit" variant="contained" disabled={savingQuota}>
                    {savingQuota ? '保存中…' : '提交完整限额对象'}
                  </Button>
                </Stack>
              </Box>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardContent>
            <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
              <PeopleOutlineIcon fontSize="small" color="primary" />
              <Typography variant="h2" component="h2">
                项目成员 ({memberIds.length})
              </Typography>
            </Stack>

            {user?.admin && (
              <Stack
                direction={{ xs: 'column', sm: 'row' }}
                spacing={1.5}
                sx={{ alignItems: { xs: 'stretch', sm: 'flex-end' }, mb: 2 }}
              >
                <TextField
                  id="add-member-select"
                  select
                  label="授予成员资格"
                  value={selectedUserId}
                  onChange={(e) => setSelectedUserId(e.target.value)}
                  disabled={memberBusy || nonMembers.length === 0}
                  slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true } }}
                  sx={{ flex: 1 }}
                >
                  <MenuItem value="">
                    {nonMembers.length === 0 ? '所有用户已是成员' : '选择用户…'}
                  </MenuItem>
                  {nonMembers.map((u) => (
                    <MenuItem key={u.id} value={u.id}>
                      {u.name} {u.admin ? '(管理员)' : ''} · {u.id.slice(0, 8)}
                    </MenuItem>
                  ))}
                </TextField>
                <Button
                  variant="contained"
                  startIcon={<PersonAddOutlinedIcon />}
                  disabled={!selectedUserId || memberBusy}
                  onClick={() => void handleAddMember()}
                >
                  添加成员
                </Button>
              </Stack>
            )}

            {memberIds.length === 0 ? (
              <Typography variant="body2" color="text.secondary">
                该项目目前没有显式成员（管理员仍可访问）。
              </Typography>
            ) : (
              <TableContainer component={Paper} variant="outlined">
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>用户</TableCell>
                      <TableCell>用户 ID</TableCell>
                      {user?.admin && <TableCell align="right">操作</TableCell>}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {memberIds.map((uid) => {
                      const matched = allUsers.find((u) => u.id === uid)
                      return (
                        <TableRow key={uid} hover>
                          <TableCell>
                            <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                              <Typography variant="body2" sx={{ fontWeight: 600 }}>
                                {matched?.name || '成员用户'}
                              </Typography>
                              {matched?.disabled && (
                                <Chip size="small" color="error" variant="outlined" label="已停用" />
                              )}
                            </Stack>
                          </TableCell>
                          <TableCell>
                            <code className="mono-id">{uid}</code>
                          </TableCell>
                          {user?.admin && (
                            <TableCell align="right">
                              <Button
                                size="small"
                                color="error"
                                variant="outlined"
                                startIcon={<PersonRemoveOutlinedIcon fontSize="small" />}
                                disabled={memberBusy}
                                onClick={() => void handleRemoveMember(uid)}
                              >
                                移除
                              </Button>
                            </TableCell>
                          )}
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </TableContainer>
            )}
          </CardContent>
        </Card>
      </Stack>
    </Box>
  )
}
