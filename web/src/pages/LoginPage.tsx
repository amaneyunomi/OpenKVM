import React, { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  InputAdornment,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import ArrowForwardIcon from '@mui/icons-material/ArrowForward'
import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined'
import LockOutlinedIcon from '@mui/icons-material/LockOutlined'
import PersonOutlineIcon from '@mui/icons-material/PersonOutlined'
import { api } from '../api/endpoints'
import { formatApiError, isAbortError } from '../api/client'
import { useAuth } from '../contexts/AuthContext'

export function LoginPage() {
  const { token, initializing, login, sessionNotice, clearSessionNotice } = useAuth()
  const navigate = useNavigate()

  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [health, setHealth] = useState<'checking' | 'up' | 'down'>('checking')
  const didSubmitLoginRef = React.useRef(false)

  useEffect(() => {
    if (!initializing && token && !didSubmitLoginRef.current) {
      navigate('/projects', { replace: true })
    }
  }, [initializing, token, navigate])

  useEffect(() => {
    const controller = new AbortController()
    api
      .healthz(controller.signal)
      .then((res) => setHealth(res.status === 'up' ? 'up' : 'down'))
      .catch((err) => {
        if (!isAbortError(err)) setHealth('down')
      })
    return () => controller.abort()
  }, [])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting) return
    const trimmedName = name.trim()
    if (!trimmedName || !password) {
      setError('请输入用户名和密码。')
      return
    }
    setSubmitting(true)
    setError(null)
    clearSessionNotice()
    didSubmitLoginRef.current = true
    try {
      const { projects } = await login(trimmedName, password)
      if (projects.length > 0) {
        navigate(`/projects/${encodeURIComponent(projects[0].id)}/servers`, {
          replace: true,
        })
      } else {
        navigate('/projects', { replace: true })
      }
    } catch (err) {
      didSubmitLoginRef.current = false
      setError(formatApiError(err))
      setSubmitting(false)
    }
  }

  return (
    <Box
      sx={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        p: 2,
        background: 'linear-gradient(135deg, #0f172a 0%, #1e293b 55%, #1d4ed8 100%)',
      }}
    >
      <Card
        elevation={6}
        variant="elevation"
        sx={{ width: '100%', maxWidth: 440, borderRadius: 3 }}
      >
        <CardContent sx={{ p: 4 }}>
          <Stack spacing={2.5}>
            <Stack direction="row" spacing={1.75} sx={{ alignItems: "center" }}>
              <Box
                sx={{
                  width: 46,
                  height: 46,
                  borderRadius: 2.5,
                  bgcolor: 'primary.main',
                  color: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <DnsOutlinedIcon />
              </Box>
              <Box>
                <Typography variant="h1" component="h1" sx={{ fontSize: '1.35rem' }}>
                  OpenKVM 控制端
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  KVM / libvirt / OVN 虚拟化管理台
                </Typography>
              </Box>
            </Stack>

            <Chip
              size="small"
              variant="outlined"
              color={health === 'up' ? 'success' : health === 'down' ? 'error' : 'default'}
              label={`控制端健康检查 (/healthz): ${
                health === 'up'
                  ? '正常 (up)'
                  : health === 'down'
                    ? '无法连接，请确认控制端或代理已启动'
                    : '检查中…'
              }`}
              sx={{ justifyContent: 'flex-start', height: 'auto', py: 0.5, '& .MuiChip-label': { whiteSpace: 'normal' } }}
            />

            {sessionNotice && (
              <Alert severity="warning" role="status">
                {sessionNotice}
              </Alert>
            )}

            {error && (
              <Alert severity="error" role="alert">
                {error}
              </Alert>
            )}

            <Box component="form" onSubmit={handleSubmit}>
              <Stack spacing={2}>
                <TextField
                  id="login-name"
                  label="用户名"
                  autoComplete="username"
                  placeholder="例如 admin"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={submitting}
                  autoFocus
                  slotProps={{
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <PersonOutlineIcon fontSize="small" color="action" />
                        </InputAdornment>
                      ),
                    },
                  }}
                />

                <TextField
                  id="login-password"
                  label="密码"
                  type="password"
                  autoComplete="current-password"
                  placeholder="输入登录密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={submitting}
                  slotProps={{
                    input: {
                      startAdornment: (
                        <InputAdornment position="start">
                          <LockOutlinedIcon fontSize="small" color="action" />
                        </InputAdornment>
                      ),
                    },
                  }}
                />

                <Button
                  type="submit"
                  variant="contained"
                  size="large"
                  fullWidth
                  endIcon={<ArrowForwardIcon />}
                  disabled={submitting}
                >
                  {submitting ? '正在登录…' : '登录管理台'}
                </Button>
              </Stack>
            </Box>

            <Typography variant="caption" color="text.secondary" sx={{ textAlign: "center" }}>
              令牌有效期 12 小时，保存在当前标签页会话中。改密或退出后旧令牌将立即失效。
            </Typography>
          </Stack>
        </CardContent>
      </Card>
    </Box>
  )
}
