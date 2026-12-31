import { useEffect, useRef, useState } from 'react'
import { Box, Button, Chip, Stack } from '@mui/material'
import KeyboardIcon from '@mui/icons-material/Keyboard'
import type RFB from '@novnc/novnc'
import { api } from '../api/endpoints'
import { Modal } from './Modal'

export function GraphicalConsole({
  projectId,
  serverId,
  token,
  onClose,
}: {
  projectId: string
  serverId: string
  token: string
  onClose: () => void
}) {
  const screen = useRef<HTMLDivElement>(null)
  const client = useRef<RFB | null>(null)
  const [status, setStatus] = useState('正在连接…')

  useEffect(() => {
    let closed = false
    import('@novnc/novnc')
      .then(({ default: RFB }) => {
        if (closed || !screen.current) return
        const rfb = new RFB(screen.current, api.consoleURL(projectId, serverId), {
          wsProtocols: ['binary', `openkvm.${token}`],
        })
        client.current = rfb
        rfb.scaleViewport = true
        rfb.addEventListener('connect', () => {
          if (!closed) setStatus('已连接')
        })
        rfb.addEventListener('disconnect', () => {
          if (!closed) setStatus('连接已关闭，请检查虚拟机运行态和控制台配置后重新打开。')
        })
      })
      .catch(() => {
        if (!closed) setStatus('控制台初始化失败，请使用 HTTPS 或 localhost 访问。')
      })
    return () => {
      closed = true
      client.current?.disconnect()
      client.current = null
    }
  }, [token, projectId, serverId])

  return (
    <Modal open wide closeOnEscape={false} title="图形控制台 · noVNC" onClose={onClose}>
      <Stack
        direction="row"
        spacing={1.5}
        sx={{ alignItems: "center", justifyContent: "space-between", mb: 1.5 }}
      >
        <Chip
          role="status"
          size="small"
          color={status === '已连接' ? 'success' : status.includes('失败') || status.includes('关闭') ? 'warning' : 'info'}
          variant="outlined"
          label={status}
        />
        <Button
          size="small"
          variant="outlined"
          startIcon={<KeyboardIcon fontSize="small" />}
          disabled={status !== '已连接'}
          onClick={() => client.current?.sendCtrlAltDel()}
        >
          发送 Ctrl+Alt+Del
        </Button>
      </Stack>
      <Box
        ref={screen}
        sx={{
          width: '100%',
          height: '60vh',
          bgcolor: '#111',
          borderRadius: 1,
          overflow: 'hidden',
        }}
      />
    </Modal>
  )
}
