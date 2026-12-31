import React, { useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Divider,
  Grid,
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
import MemoryOutlinedIcon from '@mui/icons-material/MemoryOutlined'
import PauseCircleOutlineIcon from '@mui/icons-material/PauseCircleOutlined'
import PlayCircleOutlineIcon from '@mui/icons-material/PlayCircleOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import { api } from '../api/endpoints'
import { formatApiError } from '../api/client'
import type { NodeView } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatMiB, formatMiBCompact, formatTime } from '../utils/format'

export function AdminNodesPage() {
  const { token, user } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:admin:nodes`
  const {
    data: nodes,
    loading,
    error,
    reload,
  } = useScopedQuery<NodeView[]>(
    scopeKey,
    (signal) => api.listNodes(token!, signal),
    { enabled: Boolean(token && user?.admin) },
  )

  const { data: hostInfo } = useScopedQuery<Record<string, string>>(
    `${scopeKey}:host`,
    (signal) => api.getHostInfo(token!, signal),
    { enabled: Boolean(token && user?.admin) },
  )

  const [regOpen, setRegOpen] = useState(false)
  const [name, setName] = useState('')
  const [uri, setUri] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [detailNode, setDetailNode] = useState<NodeView | null>(null)

  if (!user?.admin) {
    return (
      <Alert severity="warning" role="alert">
        权限不足 (403)：仅管理员可查看和维护计算节点。
      </Alert>
    )
  }

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || submitting) return
    if (!name.trim() || !uri.trim()) {
      setFormError('请输入节点名称和 libvirt URI。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const node = await api.registerNode(token, name.trim(), uri.trim())
      pushToast({ kind: 'success', title: `已注册节点: ${node.name}` })
      setRegOpen(false)
      setName('')
      setUri('')
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleEnabled = async (node: NodeView) => {
    if (!token || busyId) return
    setBusyId(node.id)
    try {
      await api.setNodeEnabled(token, node.id, !node.enabled)
      pushToast({
        kind: 'info',
        title: !node.enabled ? `已恢复调度: ${node.name}` : `已暂停调度: ${node.name}`,
      })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '操作失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetire = async (node: NodeView) => {
    if (!token || busyId) return
    setBusyId(node.id)
    try {
      await api.retireNode(token, node.id)
      pushToast({ kind: 'success', title: `节点已退役并注销: ${node.name}` })
      await reload()
    } catch (err) {
      pushToast({
        kind: 'error',
        title: `退役节点失败: ${node.name}`,
        detail: formatApiError(err),
      })
      void reload()
    } finally {
      setBusyId(null)
    }
  }

  const inspectNode = async (nodeId: string) => {
    if (!token) return
    try {
      const fresh = await api.getNode(token, nodeId)
      setDetailNode(fresh)
    } catch (err) {
      pushToast({ kind: 'error', title: '读取节点详情失败', detail: formatApiError(err) })
    }
  }

  return (
    <Box>
      <PageHeader
        title="计算节点管理 (管理员)"
        subtitle={
          <>
            分别显示调度开关 (<code>enabled</code>)、探活状态 (<code>online</code>)、可分配资源 (
            <code>available</code>) 与采样时间 (<code>checked_at</code>)。
          </>
        }
        actions={
          <>
            <Button
              variant="outlined"
              color="secondary"
              startIcon={<RefreshIcon className={loading ? 'spin' : ''} />}
              onClick={() => void reload()}
              disabled={loading}
            >
              刷新采样
            </Button>
            <Button
              variant="contained"
              startIcon={<AddIcon />}
              onClick={() => {
                setFormError(null)
                setRegOpen(true)
              }}
            >
              注册远端节点
            </Button>
          </>
        }
      />

      <Stack spacing={2.5}>
        {hostInfo && (
          <Card>
            <CardContent>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 1.75 }}>
                <MemoryOutlinedIcon fontSize="small" color="primary" />
                <Typography variant="h2" component="h2">
                  控制端本地 libvirt 宿主机信息 (/v1/host)
                </Typography>
              </Stack>
              <Grid container spacing={1.5}>
                {Object.entries(hostInfo).map(([k, v]) => (
                  <Grid key={k} size={{ xs: 12, sm: 6, md: 3 }}>
                    <Paper variant="outlined" sx={{ p: 1.25, bgcolor: '#f8fafc' }}>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                        {k}
                      </Typography>
                      <code className="mono-id">{v}</code>
                    </Paper>
                  </Grid>
                ))}
              </Grid>
            </CardContent>
          </Card>
        )}

        <ErrorBanner error={error} onRetry={() => void reload()} />

        {loading && !nodes ? (
          <LoadingState message="正在探测所有节点容量与 OVN chassis…" />
        ) : !nodes || nodes.length === 0 ? (
          <EmptyState title="暂无注册节点" />
        ) : (
          <TableContainer component={Paper} variant="outlined">
            <Table size="small" sx={{ minWidth: 780 }}>
              <TableHead>
                <TableRow>
                  <TableCell>节点 / URI</TableCell>
                  <TableCell title="enabled">调度</TableCell>
                  <TableCell title="online">连通</TableCell>
                  <TableCell title="available">可分配</TableCell>
                  <TableCell>已预留 / 总计</TableCell>
                  <TableCell>共享磁盘</TableCell>
                  <TableCell>OVN Chassis</TableCell>
                  <TableCell>采样时间</TableCell>
                  <TableCell align="right">维护操作</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {nodes.map((node) => (
                  <TableRow key={node.id} hover>
                    <TableCell>
                      <MuiLink
                        component="button"
                        type="button"
                        underline="hover"
                        sx={{ fontWeight: 600 }}
                        onClick={() => void inspectNode(node.id)}
                      >
                        {node.name}
                      </MuiLink>
                      <Box>
                        <code className="mono-id mono-ellipsis" title={node.id}>
                          {node.id}
                        </code>
                      </Box>
                      <Box>
                        <code className="mono-id mono-ellipsis" title={node.uri}>
                          {node.uri}
                        </code>
                      </Box>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Chip
                        size="small"
                        variant="outlined"
                        color={node.enabled ? 'success' : 'warning'}
                        label={node.enabled ? '允许调度' : '已暂停调度'}
                        sx={{ height: 24, fontSize: '0.75rem' }}
                      />
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <Chip
                        size="small"
                        variant="outlined"
                        color={node.online ? 'success' : 'error'}
                        label={node.online ? '在线 (online)' : '离线 (offline)'}
                        sx={{ height: 24, fontSize: '0.75rem' }}
                      />
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }} title={formatMiB(node.available.memory_mib)}>
                      <Typography variant="body2">{node.available.vcpus} vCPU</Typography>
                      <Typography variant="caption" color="text.secondary">
                        {formatMiBCompact(node.available.memory_mib)}
                      </Typography>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }} title={`预留 ${formatMiB(node.reserved.memory_mib)} / 总计 ${formatMiB(node.total.memory_mib)}`}>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                        预留: {node.reserved.vcpus}C / {formatMiBCompact(node.reserved.memory_mib)}
                      </Typography>
                      <Typography variant="body2">
                        总计: {node.total.vcpus}C / {formatMiBCompact(node.total.memory_mib)}
                      </Typography>
                    </TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>{node.shared_disk_available_gib} GiB</TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <code className="mono-id">{node.ovn_chassis || '—'}</code>
                    </TableCell>
                    <TableCell sx={{ minWidth: 86 }}>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.35 }}>
                        {formatTime(node.checked_at)}
                      </Typography>
                    </TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                        <Button
                          size="small"
                          variant="outlined"
                          color="secondary"
                          startIcon={
                            node.enabled ? (
                              <PauseCircleOutlineIcon fontSize="small" />
                            ) : (
                              <PlayCircleOutlineIcon fontSize="small" />
                            )
                          }
                          disabled={busyId === node.id}
                          onClick={() => void handleToggleEnabled(node)}
                        >
                          {node.enabled ? '暂停调度' : '恢复调度'}
                        </Button>
                        {node.id !== 'local' && (
                          <Button
                            size="small"
                            variant="outlined"
                            color="error"
                            startIcon={<DeleteOutlineIcon fontSize="small" />}
                            disabled={busyId === node.id}
                            onClick={() => void handleRetire(node)}
                            title="需先暂停调度并迁走节点上的所有虚拟机"
                          >
                            退役
                          </Button>
                        )}
                      </Stack>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Stack>

      <Modal open={regOpen} title="注册远端 KVM 节点" onClose={() => setRegOpen(false)}>
        <Box component="form" onSubmit={handleRegister}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <TextField
              id="node-name"
              label="节点名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 compute-b"
              required
            />
            <TextField
              id="node-uri"
              label="libvirt SSH URI"
              value={uri}
              onChange={(e) => setUri(e.target.value)}
              placeholder="qemu+ssh://operator@compute-b/system"
              required
            />
            <Typography variant="body2" color="text.secondary">
              注册时控制端会校验宿主机 UUID、x86-64 KVM 能力与共享存储目录可达性；探测未通过将返回 422。
            </Typography>
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setRegOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '正在探测注册…' : '注册节点'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>

      <Modal
        open={Boolean(detailNode)}
        title={`节点详情: ${detailNode?.name ?? ''}`}
        onClose={() => setDetailNode(null)}
      >
        {detailNode && (
          <Stack divider={<Divider />} spacing={1.25}>
            <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
              <Typography variant="body2" color="text.secondary">
                ID
              </Typography>
              <code className="mono-id">{detailNode.id}</code>
            </Stack>
            <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
              <Typography variant="body2" color="text.secondary">
                URI
              </Typography>
              <code className="mono-id">{detailNode.uri}</code>
            </Stack>
            <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
              <Typography variant="body2" color="text.secondary">
                Host UUID
              </Typography>
              <code className="mono-id">{detailNode.host_uuid || '—'}</code>
            </Stack>
            <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
              <Typography variant="body2" color="text.secondary">
                OVN Chassis
              </Typography>
              <code className="mono-id">{detailNode.ovn_chassis || '—'}</code>
            </Stack>
            <Stack direction="row" sx={{ justifyContent: "space-between" }} spacing={2}>
              <Typography variant="body2" color="text.secondary">
                最近探测时间
              </Typography>
              <Typography variant="body2">{formatTime(detailNode.checked_at)}</Typography>
            </Stack>
          </Stack>
        )}
      </Modal>
    </Box>
  )
}
