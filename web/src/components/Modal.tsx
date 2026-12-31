import React from 'react'
import {
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Typography,
} from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'

export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  wide = false,
  closeOnEscape = true,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
  wide?: boolean
  closeOnEscape?: boolean
}) {
  return (
    <Dialog
      open={open}
      onClose={(_event, reason) => {
        if (!closeOnEscape && reason === 'escapeKeyDown') return
        onClose()
      }}
      maxWidth={wide ? 'md' : 'sm'}
      fullWidth
      aria-label={title}
    >
      <DialogTitle
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 2,
          py: 1.75,
          px: 2.5,
        }}
      >
        <Typography component="span" variant="h3" sx={{ fontWeight: 600 }}>
          {title}
        </Typography>
        <IconButton size="small" onClick={onClose} aria-label="关闭弹窗">
          <CloseIcon fontSize="small" />
        </IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ px: 2.5, py: 2.25 }}>
        {children}
      </DialogContent>
      {footer && <DialogActions sx={{ px: 2.5, py: 1.5 }}>{footer}</DialogActions>}
    </Dialog>
  )
}
