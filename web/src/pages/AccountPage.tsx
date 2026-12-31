import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Divider,
  Grid,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import VerifiedUserOutlinedIcon from '@mui/icons-material/VerifiedUserOutlined'
import VpnKeyOutlinedIcon from '@mui/icons-material/VpnKeyOutlined'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { PageHeader } from '../components/PageHeader'
import { formatTime } from '../utils/format'

export function AccountPage() {
  const { token, user, expiresAt, invalidateSession } = useAuth()
  const { pushToast } = useToast()
  const navigate = useNavigate()

  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !user || submitting) return
    if (newPassword.length < 12 || newPassword.length > 1024) {
      setError('新密码长度必须为 12 到 1024 字节。')
      return
    }
    if (newPassword !== confirmPassword) {
      setError('两次输入的密码不一致。')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await api.updateUser(token, user.id, { password: newPassword })
      pushToast({
        kind: 'success',
        title: '密码修改成功',
        detail: '当前会话已被撤销，请使用新密码重新登录。',
      })
      invalidateSession('密码已修改，旧会话已撤销，请使用新密码重新登录。')
      navigate('/login', { replace: true })
    } catch (err) {
      setError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Box>
      <PageHeader
        title="账号与会话安全"
        subtitle="查看当前登录身份、令牌有效期，或修改个人登录密码。"
      />

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, md: 6 }}>
          <Card sx={{ height: '100%' }}>
            <CardContent>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                <VerifiedUserOutlinedIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  当前会话信息 (/v1/me)
                </Typography>
              </Stack>
              <Stack divider={<Divider />} spacing={1.25}>
                <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                  <Typography variant="body2" color="text.secondary">
                    用户名
                  </Typography>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {user?.name}
                  </Typography>
                </Stack>
                <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                  <Typography variant="body2" color="text.secondary">
                    用户 ID
                  </Typography>
                  <code className="mono-id">{user?.id}</code>
                </Stack>
                <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                  <Typography variant="body2" color="text.secondary">
                    角色
                  </Typography>
                  <Typography variant="body2">
                    {user?.admin ? '平台管理员 (admin)' : '项目成员'}
                  </Typography>
                </Stack>
                <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
                  <Typography variant="body2" color="text.secondary">
                    令牌过期时间
                  </Typography>
                  <Typography variant="body2">{formatTime(expiresAt)}</Typography>
                </Stack>
              </Stack>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, md: 6 }}>
          <Card sx={{ height: '100%' }}>
            <CardContent>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 2 }}>
                <VpnKeyOutlinedIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  修改登录密码
                </Typography>
              </Stack>
              <Box component="form" onSubmit={handleChangePassword}>
                <Stack spacing={2}>
                  {error && (
                    <Alert severity="error" role="alert">
                      {error}
                    </Alert>
                  )}
                  <TextField
                    id="self-pw"
                    label="新密码 (12–1024 字节)"
                    type="password"
                    slotProps={{ htmlInput: { minLength: 12 } }}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    required
                  />
                  <TextField
                    id="self-pw-confirm"
                    label="确认新密码"
                    type="password"
                    slotProps={{ htmlInput: { minLength: 12 } }}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    required
                  />
                  <Typography variant="body2" color="text.secondary">
                    修改密码成功后，服务端会撤销当前用户的所有有效令牌，您需要重新登录。
                  </Typography>
                  <Stack direction="row" sx={{ justifyContent: "flex-end" }}>
                    <Button type="submit" variant="contained" disabled={submitting}>
                      {submitting ? '提交中…' : '更新密码'}
                    </Button>
                  </Stack>
                </Stack>
              </Box>
            </CardContent>
          </Card>
        </Grid>
      </Grid>
    </Box>
  )
}
