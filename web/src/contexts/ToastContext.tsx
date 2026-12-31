import React, { createContext, useCallback, useContext, useMemo, useState } from 'react'
import { Alert, AlertTitle, Box, IconButton, Stack } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'

export type ToastKind = 'success' | 'error' | 'info' | 'warning'

export interface ToastItem {
  id: string
  kind: ToastKind
  title: string
  detail?: string
}

interface ToastContextValue {
  pushToast: (toast: Omit<ToastItem, 'id'>) => void
  dismissToast: (id: string) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }, [])

  const pushToast = useCallback(
    (toast: Omit<ToastItem, 'id'>) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      setToasts((prev) => [...prev.slice(-4), { ...toast, id }])
      window.setTimeout(() => {
        dismissToast(id)
      }, 5000)
    },
    [dismissToast],
  )

  const value = useMemo(() => ({ pushToast, dismissToast }), [pushToast, dismissToast])

  return (
    <ToastContext.Provider value={value}>
      {children}
      <Box
        aria-live="polite"
        aria-label="系统通知"
        sx={{
          position: 'fixed',
          bottom: 20,
          right: 20,
          zIndex: (t) => t.zIndex.snackbar,
          maxWidth: 420,
          width: 'calc(100vw - 32px)',
          pointerEvents: 'none',
        }}
      >
        <Stack spacing={1}>
          {toasts.map((toast) => (
            <Alert
              key={toast.id}
              severity={toast.kind}
              variant="filled"
              role="status"
              sx={{
                pointerEvents: 'auto',
                boxShadow: 4,
                alignItems: 'flex-start',
              }}
              action={
                <IconButton
                  size="small"
                  color="inherit"
                  onClick={() => dismissToast(toast.id)}
                  aria-label="关闭通知"
                >
                  <CloseIcon fontSize="small" />
                </IconButton>
              }
            >
              {toast.detail ? (
                <>
                  <AlertTitle sx={{ mb: 0.25, fontSize: '0.875rem', fontWeight: 600 }}>
                    {toast.title}
                  </AlertTitle>
                  <Box sx={{ fontSize: '0.8rem', wordBreak: 'break-word' }}>{toast.detail}</Box>
                </>
              ) : (
                toast.title
              )}
            </Alert>
          ))}
        </Stack>
      </Box>
    </ToastContext.Provider>
  )
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used inside ToastProvider')
  return ctx
}
