import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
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
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import SettingsOutlinedIcon from '@mui/icons-material/SettingsOutlined'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { Project } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { EmptyState, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatMiB } from '../utils/format'

export function AdminProjectsPage() {
  const { token, user, projects, projectsLoading, refreshProjects } = useAuth()
  const { pushToast } = useToast()

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  if (!user?.admin) {
    return (
      <Alert severity="warning" role="alert">
        权限不足 (403)：仅管理员可创建或删除项目。
      </Alert>
    )
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || submitting) return
    if (!name.trim()) {
      setFormError('请输入项目名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createProject(token, name.trim())
      pushToast({ kind: 'success', title: `已创建项目: ${created.name}` })
      setCreateOpen(false)
      setName('')
      await refreshProjects()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (proj: Project) => {
    if (!token || busyId) return
    setBusyId(proj.id)
    try {
      await api.deleteProject(token, proj.id)
      pushToast({ kind: 'success', title: `已删除空项目: ${proj.name}` })
      await refreshProjects()
    } catch (err) {
      pushToast({ kind: 'error', title: '删除项目失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Box>
      <PageHeader
        title="项目管理 (管理员)"
        subtitle="创建租户项目、删除空项目，或进入项目概览管理成员资格与配额限额。"
        actions={
          <>
            <Button
              variant="outlined"
              color="secondary"
              startIcon={<RefreshIcon className={projectsLoading ? 'spin' : ''} />}
              onClick={() => void refreshProjects().catch(() => undefined)}
              disabled={projectsLoading}
            >
              刷新
            </Button>
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => {
                setFormError(null)
                setCreateOpen(true)
              }}
            >
              新建项目
            </Button>
          </>
        }
      />

      {projectsLoading && projects.length === 0 ? (
        <LoadingState message="正在读取项目列表…" />
      ) : projects.length === 0 ? (
        <EmptyState title="暂无项目" />
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" sx={{ minWidth: 680 }}>
            <TableHead>
              <TableRow>
                <TableCell>名称 / ID</TableCell>
                <TableCell>成员数</TableCell>
                <TableCell>计算配额上限</TableCell>
                <TableCell>存储 / 网络上限</TableCell>
                <TableCell align="right">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {projects.map((proj) => (
                <TableRow key={proj.id} hover>
                  <TableCell>
                    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                      <FolderOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {proj.name}
                      </Typography>
                    </Stack>
                    <code className="mono-id">{proj.id}</code>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>{Object.keys(proj.members || {}).length} 人</TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {proj.quota.servers} 台 · {proj.quota.vcpus} vCPU ·{' '}
                    {formatMiB(proj.quota.memory_mib)}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    {proj.quota.disk_gib} GiB · {proj.quota.networks} 网络 ·{' '}
                    {proj.quota.floating_ips} 浮动 IP
                  </TableCell>
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                    <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                      <Button
                        component={Link}
                        to={`/projects/${encodeURIComponent(proj.id)}/overview`}
                        size="small"
                        variant="outlined"
                        color="secondary"
                        startIcon={<SettingsOutlinedIcon fontSize="small" />}
                      >
                        成员与配额
                      </Button>
                      <Button
                        size="small"
                        variant="outlined"
                        color="error"
                        startIcon={<DeleteOutlineIcon fontSize="small" />}
                        disabled={busyId === proj.id}
                        onClick={() => void handleDelete(proj)}
                      >
                        删除空项目
                      </Button>
                    </Stack>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <Modal open={createOpen} title="新建项目" onClose={() => setCreateOpen(false)}>
        <Box component="form" onSubmit={handleCreate}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <TextField
              id="proj-name"
              label="项目名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 team-a"
              required
            />
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '创建中…' : '创建项目'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}
