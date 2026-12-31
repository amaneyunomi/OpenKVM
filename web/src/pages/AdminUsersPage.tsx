import React, { useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  FormControlLabel,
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
import HowToRegOutlinedIcon from '@mui/icons-material/HowToRegOutlined'
import PeopleOutlineIcon from '@mui/icons-material/PeopleOutlined'
import PersonOffOutlinedIcon from '@mui/icons-material/PersonOffOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import VpnKeyOutlinedIcon from '@mui/icons-material/VpnKeyOutlined'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { User } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'

export function AdminUsersPage() {
  const { token, user: currentUser } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:admin:users`
  const {
    data: users,
    loading,
    error,
    reload,
  } = useScopedQuery<User[]>(
    scopeKey,
    (signal) => api.listUsers(token!, signal),
    { enabled: Boolean(token && currentUser?.admin) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [isAdmin, setIsAdmin] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  const [resetTarget, setResetTarget] = useState<User | null>(null)
  const [resetPassword, setResetPassword] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  if (!currentUser?.admin) {
    return (
      <Alert severity="warning" role="alert">
        权限不足 (403)：仅管理员可管理平台用户。
      </Alert>
    )
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || submitting) return
    if (password.length < 12) {
      setFormError('密码长度至少需要 12 字节。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const created = await api.createUser(token, {
        name: name.trim(),
        password,
        admin: isAdmin,
      })
      pushToast({ kind: 'success', title: `已创建用户: ${created.name}` })
      setCreateOpen(false)
      setName('')
      setPassword('')
      setIsAdmin(false)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleDisabled = async (target: User) => {
    if (!token || busyId) return
    setBusyId(target.id)
    try {
      await api.updateUser(token, target.id, { disabled: !target.disabled })
      pushToast({
        kind: 'info',
        title: !target.disabled
          ? `已停用账号并撤销其会话: ${target.name}`
          : `已启用账号: ${target.name}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '操作失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !resetTarget || submitting) return
    if (resetPassword.length < 12) {
      setFormError('新密码长度至少需要 12 字节。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      await api.updateUser(token, resetTarget.id, { password: resetPassword })
      pushToast({
        kind: 'success',
        title: `已重置用户密码: ${resetTarget.name}`,
        detail: '该用户的所有活动会话已被撤销。',
      })
      setResetTarget(null)
      setResetPassword('')
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (target: User) => {
    if (!token || busyId) return
    setBusyId(target.id)
    try {
      await api.deleteUser(token, target.id)
      pushToast({ kind: 'success', title: `已删除用户: ${target.name}` })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '删除用户失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Box>
      <PageHeader
        title="用户管理 (管理员)"
        subtitle="密码长度为 12–1024 字节；修改密码或停用账号会立即撤销该用户的全部会话。"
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
              onClick={() => {
                setFormError(null)
                setCreateOpen(true)
              }}
            >
              创建用户
            </Button>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !users ? (
        <LoadingState message="正在读取用户列表…" />
      ) : !users || users.length === 0 ? (
        <EmptyState title="暂无用户" />
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" sx={{ minWidth: 640 }}>
            <TableHead>
              <TableRow>
                <TableCell>用户名 / ID</TableCell>
                <TableCell>角色</TableCell>
                <TableCell>状态</TableCell>
                <TableCell align="right">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {users.map((u) => {
                const isSelf = u.id === currentUser.id
                return (
                  <TableRow key={u.id} hover>
                    <TableCell>
                      <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                        <PeopleOutlineIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>
                          {u.name}
                        </Typography>
                        {isSelf && (
                          <Chip
                            size="small"
                            color="info"
                            variant="outlined"
                            label="当前登录"
                            sx={{ height: 20, fontSize: '0.7rem' }}
                          />
                        )}
                      </Stack>
                      <code className="mono-id">{u.id}</code>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Chip
                        size="small"
                        variant="outlined"
                        color={u.admin ? 'warning' : 'default'}
                        label={u.admin ? '管理员 (admin)' : '普通成员'}
                        sx={{ height: 24, fontSize: '0.75rem' }}
                      />
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Chip
                        size="small"
                        variant="outlined"
                        color={u.disabled ? 'error' : 'success'}
                        label={u.disabled ? '已停用' : '正常'}
                        sx={{ height: 24, fontSize: '0.75rem' }}
                      />
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                        <Button
                          size="small"
                          variant="outlined"
                          color="secondary"
                          startIcon={<VpnKeyOutlinedIcon fontSize="small" />}
                          onClick={() => {
                            setResetTarget(u)
                            setResetPassword('')
                            setFormError(null)
                          }}
                        >
                          改密
                        </Button>
                        <Button
                          size="small"
                          variant="outlined"
                          color="secondary"
                          startIcon={
                            u.disabled ? (
                              <HowToRegOutlinedIcon fontSize="small" />
                            ) : (
                              <PersonOffOutlinedIcon fontSize="small" />
                            )
                          }
                          disabled={busyId === u.id || isSelf}
                          onClick={() => void handleToggleDisabled(u)}
                        >
                          {u.disabled ? '启用' : '停用'}
                        </Button>
                        <Button
                          size="small"
                          variant="outlined"
                          color="error"
                          startIcon={<DeleteOutlineIcon fontSize="small" />}
                          disabled={busyId === u.id || isSelf}
                          onClick={() => void handleDelete(u)}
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

      <Modal open={createOpen} title="创建新用户" onClose={() => setCreateOpen(false)}>
        <Box component="form" onSubmit={handleCreate}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <TextField
              id="user-name"
              label="用户名"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 alice"
              required
            />
            <TextField
              id="user-pw"
              label="初始密码 (至少 12 字节)"
              type="password"
              slotProps={{ htmlInput: { minLength: 12 } }}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            <FormControlLabel
              control={
                <Checkbox
                  size="small"
                  checked={isAdmin}
                  onChange={(e) => setIsAdmin(e.target.checked)}
                />
              }
              label="授予平台管理员权限 (admin)"
            />
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '创建中…' : '创建用户'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>

      <Modal
        open={Boolean(resetTarget)}
        title={`重置密码: ${resetTarget?.name ?? ''}`}
        onClose={() => setResetTarget(null)}
      >
        <Box component="form" onSubmit={handleResetPassword}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <TextField
              id="reset-pw"
              label="新密码 (12–1024 字节)"
              type="password"
              slotProps={{ htmlInput: { minLength: 12 } }}
              value={resetPassword}
              onChange={(e) => setResetPassword(e.target.value)}
              required
            />
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setResetTarget(null)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '提交中…' : '确认改密'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}
