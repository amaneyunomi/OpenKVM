import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Grid,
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
import AddIcon from '@mui/icons-material/Add'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined'
import EditOutlinedIcon from '@mui/icons-material/EditOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import SecurityOutlinedIcon from '@mui/icons-material/SecurityOutlined'
import { api } from '../api/endpoints'
import { ApiError, formatApiError } from '../api/client'
import type {
  Resource,
  SecurityDirection,
  SecurityProtocol,
  SecurityRule,
} from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatTime } from '../utils/format'

interface EditableRule {
  direction: SecurityDirection
  protocol: SecurityProtocol
  remote_cidr: string
  port_min: string
  port_max: string
}

function toEditable(rules: SecurityRule[] = []): EditableRule[] {
  return rules.map((r) => ({
    direction: r.direction,
    protocol: r.protocol,
    remote_cidr: r.remote_cidr ?? '',
    port_min: r.port_min ? String(r.port_min) : '',
    port_max: r.port_max ? String(r.port_max) : '',
  }))
}

function serializeRules(rows: EditableRule[]): SecurityRule[] {
  return rows.map((row) => {
    const out: SecurityRule = {
      direction: row.direction,
      protocol: row.protocol,
    }
    if (row.remote_cidr.trim()) {
      out.remote_cidr = row.remote_cidr.trim()
    }
    if (row.protocol === 'tcp' || row.protocol === 'udp') {
      const pMin = row.port_min.trim() ? Number(row.port_min) : undefined
      const pMax = row.port_max.trim() ? Number(row.port_max) : undefined
      if (pMin !== undefined || pMax !== undefined) {
        if (
          pMin === undefined ||
          pMax === undefined ||
          !Number.isInteger(pMin) ||
          !Number.isInteger(pMax) ||
          pMin < 1 ||
          pMax > 65535 ||
          pMin > pMax
        ) {
          throw new Error('起止端口须同时填写或同时留空，范围为 1–65535，起始端口不能大于结束端口。')
        }
        out.port_min = pMin
        out.port_max = pMax
      }
    }
    return out
  })
}

export function SecurityGroupsPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:security-groups`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: groups,
    loading,
    error,
    reload,
    setData: setGroups,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'security-groups', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [createOpen, setCreateOpen] = useState(false)
  const [name, setName] = useState('')
  const [editTarget, setEditTarget] = useState<Resource | null>(null)
  const [rulesDraft, setRulesDraft] = useState<EditableRule[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const hasPending = useMemo(
    () => (groups ?? []).some((g) => g.status === 'pending'),
    [groups],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(
          token,
          projectId,
          'security-groups',
          controller.signal,
        )
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setGroups(list)
        }
      } catch {
        // ignore
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setGroups])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || submitting) return
    if (!name.trim()) {
      setFormError('请输入安全组名称。')
      return
    }
    setSubmitting(true)
    setFormError(null)
    try {
      const rules = serializeRules(rulesDraft)
      const created = await api.createResource(
        token,
        projectId,
        'security-groups',
        { name: name.trim(), spec: { rules } },
      )
      pushToast({ kind: 'info', title: `已提交创建安全组: ${created.name}` })
      setCreateOpen(false)
      setName('')
      setRulesDraft([])
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleReplaceRules = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || !editTarget || submitting) return
    setSubmitting(true)
    setFormError(null)
    try {
      const rules = serializeRules(rulesDraft)
      await api.replaceSecurityGroupRules(token, projectId, editTarget.id, rules)
      pushToast({ kind: 'info', title: `已提交整体替换规则: ${editTarget.name}` })
      setEditTarget(null)
      await reload()
    } catch (err) {
      setFormError(formatApiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (sg: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(sg.id)
    try {
      await api.deleteResource(token, projectId, 'security-groups', sg.id)
      pushToast({ kind: 'info', title: `已提交删除安全组: ${sg.name}` })
      const reqScope = scopeKey
      const poll = async () => {
        if (activeScopeRef.current !== reqScope) return
        try {
          await api.getResource(token, projectId, 'security-groups', sg.id)
          window.setTimeout(() => void poll(), 1200)
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            void reload()
          }
        }
      }
      window.setTimeout(() => void poll(), 800)
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '删除安全组失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (sg: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(sg.id)
    try {
      await api.retryResource(token, projectId, 'security-groups', sg.id)
      pushToast({ kind: 'info', title: `已重试任务: ${sg.name}` })
      await reload()
    } catch (err) {
      pushToast({ kind: 'error', title: '重试失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Box>
      <PageHeader
        title="OVN 安全组"
        subtitle="规则放行新 IPv4 连接（已获准连接的应答流量与 ARP/DHCP 自动放行）。编辑规则将整体替换现有列表。"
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
                setName('')
                setRulesDraft([
                  {
                    direction: 'ingress',
                    protocol: 'tcp',
                    remote_cidr: '',
                    port_min: '22',
                    port_max: '22',
                  },
                ])
                setFormError(null)
                setCreateOpen(true)
              }}
            >
              创建安全组
            </Button>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !groups ? (
        <LoadingState message="正在读取项目安全组…" />
      ) : !groups || groups.length === 0 ? (
        <EmptyState
          title="该项目下暂无安全组"
          description="创建安全组后可绑定到 OVN 虚拟机，控制入站与出站新连接。"
        />
      ) : (
        <Stack spacing={2}>
          {groups.map((sg) => (
            <Card key={sg.id}>
              <CardContent>
                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  spacing={1.5}
                  sx={{ justifyContent: "space-between", alignItems: { xs: 'flex-start', sm: 'center' }, mb: 1.5 }}
                >
                  <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }} useFlexGap>
                    <SecurityOutlinedIcon fontSize="small" color="primary" />
                    <Typography variant="h3" component="h3">
                      {sg.name}
                    </Typography>
                    <code className="mono-id">{sg.id}</code>
                    <ResourceStatusBadge status={sg.status} operation={sg.operation} />
                  </Stack>
                  <Stack direction="row" spacing={0.75}>
                    <Button
                      size="small"
                      variant="outlined"
                      color="secondary"
                      startIcon={<EditOutlinedIcon fontSize="small" />}
                      disabled={sg.status !== 'ready'}
                      onClick={() => {
                        setEditTarget(sg)
                        setRulesDraft(toEditable(sg.spec.rules ?? []))
                        setFormError(null)
                      }}
                    >
                      编辑规则
                    </Button>
                    {sg.status === 'error' && (
                      <Button
                        size="small"
                        variant="outlined"
                        color="warning"
                        startIcon={<ReplayIcon fontSize="small" />}
                        disabled={busyId === sg.id}
                        onClick={() => void handleRetry(sg)}
                      >
                        重试
                      </Button>
                    )}
                    <Button
                      size="small"
                      variant="outlined"
                      color="error"
                      startIcon={<DeleteOutlineIcon fontSize="small" />}
                      disabled={busyId === sg.id}
                      onClick={() => void handleDelete(sg)}
                    >
                      删除
                    </Button>
                  </Stack>
                </Stack>

                {sg.error && (
                  <Alert severity="error" sx={{ mb: 1.5 }}>
                    {sg.error}
                  </Alert>
                )}

                {(sg.spec.rules ?? []).length === 0 ? (
                  <Typography variant="body2" color="text.secondary">
                    规则列表为空（绑定空规则组将阻止除 ARP/DHCP 外的普通新连接）。创建于{' '}
                    {formatTime(sg.created_at)}
                  </Typography>
                ) : (
                  <TableContainer component={Paper} variant="outlined">
                    <Table size="small" sx={{ minWidth: 520 }}>
                      <TableHead>
                        <TableRow>
                          <TableCell>方向</TableCell>
                          <TableCell>协议</TableCell>
                          <TableCell>远端 CIDR</TableCell>
                          <TableCell>目标端口范围</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {(sg.spec.rules ?? []).map((rule, idx) => (
                          <TableRow key={idx} hover>
                            <TableCell>
                              {rule.direction === 'ingress' ? '入站 (ingress)' : '出站 (egress)'}
                            </TableCell>
                            <TableCell>
                              <code>{rule.protocol.toUpperCase()}</code>
                            </TableCell>
                            <TableCell>
                              <code className="mono-id">{rule.remote_cidr || '任意 IPv4'}</code>
                            </TableCell>
                            <TableCell>
                              {rule.port_min && rule.port_max
                                ? rule.port_min === rule.port_max
                                  ? rule.port_min
                                  : `${rule.port_min}–${rule.port_max}`
                                : '全部'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </TableContainer>
                )}
              </CardContent>
            </Card>
          ))}
        </Stack>
      )}

      <Modal open={createOpen} title="创建安全组" onClose={() => setCreateOpen(false)} wide>
        <Box component="form" onSubmit={handleCreate}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <TextField
              id="sg-name"
              label="安全组名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 web-tier"
              required
            />
            <RulesEditor rows={rulesDraft} onChange={setRulesDraft} />
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setCreateOpen(false)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '提交中…' : '创建安全组'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>

      <Modal
        open={Boolean(editTarget)}
        title={`替换安全组规则: ${editTarget?.name ?? ''}`}
        onClose={() => setEditTarget(null)}
        wide
      >
        <Box component="form" onSubmit={handleReplaceRules}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}
            <RulesEditor rows={rulesDraft} onChange={setRulesDraft} />
            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={() => setEditTarget(null)}>
                取消
              </Button>
              <Button type="submit" variant="contained" disabled={submitting}>
                {submitting ? '提交中…' : '保存并整体替换规则'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}

function RulesEditor({
  rows,
  onChange,
}: {
  rows: EditableRule[]
  onChange: React.Dispatch<React.SetStateAction<EditableRule[]>>
}) {
  return (
    <Paper variant="outlined" sx={{ p: 2, bgcolor: '#f8fafc' }}>
      <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center", mb: 1.5 }}>
        <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
          放行规则 ({rows.length})
        </Typography>
        <Button
          size="small"
          variant="outlined"
          color="secondary"
          startIcon={<AddIcon fontSize="small" />}
          onClick={() =>
            onChange((prev) => [
              ...prev,
              {
                direction: 'ingress',
                protocol: 'tcp',
                remote_cidr: '',
                port_min: '',
                port_max: '',
              },
            ])
          }
        >
          添加规则
        </Button>
      </Stack>

      {rows.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          空列表将清空所有业务放行规则。
        </Typography>
      ) : (
        <Stack spacing={1.25}>
          {rows.map((row, i) => {
            const portsAllowed = row.protocol === 'tcp' || row.protocol === 'udp'
            return (
              <Grid key={i} container spacing={1} sx={{ alignItems: "center" }}>
                <Grid size={{ xs: 6, sm: 2.2 }}>
                  <TextField
                    select
                    value={row.direction}
                    slotProps={{
                      select: {
                        inputProps: { 'aria-label': `规则 ${i + 1} 方向` },
                      },
                    }}
                    onChange={(e) =>
                      onChange((prev) =>
                        prev.map((r, idx) =>
                          idx === i
                            ? { ...r, direction: e.target.value as SecurityDirection }
                            : r,
                        ),
                      )
                    }
                  >
                    <MenuItem value="ingress">ingress (入站)</MenuItem>
                    <MenuItem value="egress">egress (出站)</MenuItem>
                  </TextField>
                </Grid>
                <Grid size={{ xs: 6, sm: 1.8 }}>
                  <TextField
                    select
                    value={row.protocol}
                    slotProps={{
                      select: {
                        inputProps: { 'aria-label': `规则 ${i + 1} 协议` },
                      },
                    }}
                    onChange={(e) =>
                      onChange((prev) =>
                        prev.map((r, idx) =>
                          idx === i
                            ? {
                                ...r,
                                protocol: e.target.value as SecurityProtocol,
                                port_min:
                                  e.target.value === 'tcp' || e.target.value === 'udp'
                                    ? r.port_min
                                    : '',
                                port_max:
                                  e.target.value === 'tcp' || e.target.value === 'udp'
                                    ? r.port_max
                                    : '',
                              }
                            : r,
                        ),
                      )
                    }
                  >
                    <MenuItem value="tcp">tcp</MenuItem>
                    <MenuItem value="udp">udp</MenuItem>
                    <MenuItem value="icmp">icmp</MenuItem>
                    <MenuItem value="any">any</MenuItem>
                  </TextField>
                </Grid>
                <Grid size={{ xs: 12, sm: 3 }}>
                  <TextField
                    placeholder="远端 CIDR (可空)"
                    value={row.remote_cidr}
                    slotProps={{ htmlInput: { 'aria-label': `规则 ${i + 1} 远端 CIDR` } }}
                    onChange={(e) =>
                      onChange((prev) =>
                        prev.map((r, idx) =>
                          idx === i ? { ...r, remote_cidr: e.target.value } : r,
                        ),
                      )
                    }
                  />
                </Grid>
                <Grid size={{ xs: 5, sm: 1.9 }}>
                  <TextField
                    type="number"
                    placeholder="起始端口"
                    disabled={!portsAllowed}
                    value={row.port_min}
                    slotProps={{
                      htmlInput: { 'aria-label': `规则 ${i + 1} 起始端口`, min: 1, max: 65535 },
                    }}
                    onChange={(e) =>
                      onChange((prev) =>
                        prev.map((r, idx) =>
                          idx === i ? { ...r, port_min: e.target.value } : r,
                        ),
                      )
                    }
                  />
                </Grid>
                <Grid size={{ xs: 5, sm: 1.9 }}>
                  <TextField
                    type="number"
                    placeholder="结束端口"
                    disabled={!portsAllowed}
                    value={row.port_max}
                    slotProps={{
                      htmlInput: { 'aria-label': `规则 ${i + 1} 结束端口`, min: 1, max: 65535 },
                    }}
                    onChange={(e) =>
                      onChange((prev) =>
                        prev.map((r, idx) =>
                          idx === i ? { ...r, port_max: e.target.value } : r,
                        ),
                      )
                    }
                  />
                </Grid>
                <Grid size={{ xs: 2, sm: 1.2 }}>
                  <Button
                    size="small"
                    variant="outlined"
                    color="error"
                    fullWidth
                    onClick={() => onChange((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    移除
                  </Button>
                </Grid>
              </Grid>
            )
          })}
        </Stack>
      )}
    </Paper>
  )
}
