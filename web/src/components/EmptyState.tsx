import React from 'react'
import {
  Alert,
  AlertTitle,
  Box,
  Button,
  CircularProgress,
  Paper,
  Stack,
  Typography,
} from '@mui/material'
import InboxOutlinedIcon from '@mui/icons-material/InboxOutlined'
import { ApiError, formatApiError } from '../api/client'

export function LoadingState({ message = '加载中…' }: { message?: string }) {
  return (
    <Stack spacing={1.5} sx={{ alignItems: "center", justifyContent: "center", py: 6, px: 2 }}>
      <CircularProgress size={28} />
      <Typography variant="body2" color="text.secondary">
        {message}
      </Typography>
    </Stack>
  )
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string
  description?: string
  action?: React.ReactNode
}) {
  return (
    <Paper variant="outlined" sx={{ py: 6, px: 3, textAlign: 'center' }}>
      <Stack sx={{ alignItems: "center" }} spacing={1.25}>
        <InboxOutlinedIcon sx={{ fontSize: 36, color: 'text.disabled' }} />
        <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
          {title}
        </Typography>
        {description && (
          <Typography variant="body2" color="text.secondary" sx={{ maxWidth: 480 }}>
            {description}
          </Typography>
        )}
        {action && <Box sx={{ pt: 1 }}>{action}</Box>}
      </Stack>
    </Paper>
  )
}

export function ErrorBanner({
  error,
  onRetry,
}: {
  error: unknown
  onRetry?: () => void
}) {
  if (!error) return null
  const isForbidden = error instanceof ApiError && error.status === 403
  return (
    <Alert
      severity={isForbidden ? 'warning' : 'error'}
      role="alert"
      action={
        onRetry ? (
          <Button color="inherit" size="small" variant="outlined" onClick={onRetry}>
            重试
          </Button>
        ) : undefined
      }
      sx={{ mb: 2 }}
    >
      <AlertTitle sx={{ fontWeight: 600 }}>
        {isForbidden ? '权限不足 (403)' : '请求失败'}
      </AlertTitle>
      {formatApiError(error)}
    </Alert>
  )
}
