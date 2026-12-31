import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Chip,
  InputLabel,
  LinearProgress,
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
import AlbumOutlinedIcon from '@mui/icons-material/AlbumOutlined'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutlined'
import DownloadIcon from '@mui/icons-material/Download'
import RefreshIcon from '@mui/icons-material/Refresh'
import ReplayIcon from '@mui/icons-material/Replay'
import UploadIcon from '@mui/icons-material/Upload'
import { api } from '../api/endpoints'
import { ApiError, formatApiError, isAbortError } from '../api/client'
import { diskFormats, type ImageFormat, type Resource } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
import { PageHeader } from '../components/PageHeader'
import { formatBytes, formatTime } from '../utils/format'

export function ImagesPage() {
  const { projectId = '' } = useParams<{ projectId: string }>()
  const { token } = useAuth()
  const { pushToast } = useToast()

  const scopeKey = `${token || ''}:${projectId}:images`
  const activeScopeRef = useRef(scopeKey)
  activeScopeRef.current = scopeKey

  const {
    data: images,
    loading,
    error,
    reload,
    setData: setImages,
  } = useScopedQuery<Resource[]>(
    scopeKey,
    (signal) => api.listResources(token!, projectId, 'images', signal),
    { enabled: Boolean(token && projectId) },
  )

  const [uploadModalOpen, setUploadModalOpen] = useState(false)
  const [reuploadTarget, setReuploadTarget] = useState<Resource | null>(null)
  const [imageName, setImageName] = useState('')
  const [format, setFormat] = useState<ImageFormat>('raw')
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState<{ percent: number; loaded: number; total: number } | null>(
    null,
  )
  const [uploadPhaseText, setUploadPhaseText] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const uploadAbortRef = useRef<AbortController | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort()
    }
  }, [scopeKey])

  const hasPending = useMemo(
    () => (images ?? []).some((i) => i.status === 'pending' || i.status === 'uploading'),
    [images],
  )

  useEffect(() => {
    if (!hasPending || !token || !projectId) return
    const reqScope = scopeKey
    const controller = new AbortController()
    const timer = window.setInterval(async () => {
      try {
        const list = await api.listResources(token, projectId, 'images', controller.signal)
        if (!controller.signal.aborted && activeScopeRef.current === reqScope) {
          setImages(list)
        }
      } catch {
        // ignore transient poll failures
      }
    }, 1500)
    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [hasPending, token, projectId, scopeKey, setImages])

  const resetUploadModal = () => {
    uploadAbortRef.current?.abort()
    setUploadModalOpen(false)
    setReuploadTarget(null)
    setImageName('')
    setFormat('raw')
    setFile(null)
    setUploading(false)
    setProgress(null)
    setUploadPhaseText(null)
    setFormError(null)
  }

  const handleRegisterAndUpload = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!token || !projectId || uploading) return
    if (!file) {
      setFormError('请选择镜像文件。')
      return
    }
    if (!reuploadTarget && !imageName.trim()) {
      setFormError('请输入镜像名称。')
      return
    }
    if (reuploadTarget && file.size !== reuploadTarget.spec.size_bytes) {
      setFormError(
        `所选文件大小 (${file.size} 字节) 与已登记的 size_bytes (${reuploadTarget.spec.size_bytes} 字节) 不一致。`,
      )
      return
    }

    setUploading(true)
    setFormError(null)
    const controller = new AbortController()
    uploadAbortRef.current = controller
    let targetImg = reuploadTarget

    try {
      if (!targetImg) {
        setUploadPhaseText('正在登记镜像元数据 (spec.size_bytes)…')
        targetImg = await api.createResource(
          token,
          projectId,
          'images',
          { name: imageName.trim(), spec: { size_bytes: file.size, image_format: format } },
          controller.signal,
        )
        setReuploadTarget(targetImg)
        void reload()
      }

      setUploadPhaseText('正在上传镜像文件…')
      const readyImg = await api.uploadImageData(token, projectId, targetImg.id, file, {
        signal: controller.signal,
        onProgress: (p) => {
          setProgress(p)
          if (p.percent >= 100) {
            setUploadPhaseText('字节发送完成，正在等待控制端计算 SHA-256 并确认落盘…')
          }
        },
      })

      pushToast({
        kind: 'success',
        title: `镜像上传并校验就绪: ${readyImg.name}`,
        detail: readyImg.sha256 ? `SHA-256: ${readyImg.sha256}` : undefined,
      })
      resetUploadModal()
      await reload()
    } catch (err) {
      if (isAbortError(err)) {
        setFormError('上传已取消。若镜像状态回到 awaiting_upload，可重新选择同大小文件上传。')
      } else {
        setFormError(formatApiError(err))
      }
      if (targetImg && token && projectId) {
        try {
          const latest = await api.getResource(token, projectId, 'images', targetImg.id)
          setReuploadTarget(latest)
        } catch {
          // ignore
        }
      }
      void reload()
    } finally {
      setUploading(false)
      setUploadPhaseText(null)
    }
  }

  const handleDownload = async (img: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(img.id)
    try {
      await api.downloadImageData(
        token,
        projectId,
        img.id,
        `${img.name || img.id}.${img.spec.image_format || 'raw'}`,
      )
      pushToast({ kind: 'success', title: `已开始下载镜像: ${img.name}` })
    } catch (err) {
      pushToast({ kind: 'error', title: '下载失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleDelete = async (img: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(img.id)
    try {
      await api.deleteResource(token, projectId, 'images', img.id)
      pushToast({
        kind: 'info',
        title:
          img.operation === 'snapshot'
            ? `已提交取消快照: ${img.name}`
            : `已提交删除镜像: ${img.name}`,
      })
      const reqScope = scopeKey
      const poll = async () => {
        if (activeScopeRef.current !== reqScope) return
        try {
          await api.getResource(token, projectId, 'images', img.id)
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
      pushToast({ kind: 'error', title: '删除失败', detail: formatApiError(err) })
    } finally {
      setBusyId(null)
    }
  }

  const handleRetry = async (img: Resource) => {
    if (!token || !projectId || busyId) return
    setBusyId(img.id)
    try {
      await api.retryResource(token, projectId, 'images', img.id)
      pushToast({ kind: 'info', title: `已重试任务: ${img.name}` })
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
        title="镜像管理"
        subtitle="上传独立磁盘镜像或可引导的 ISO 安装介质。关机后的系统盘可在虚拟机详情中封装并下载。"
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
                setReuploadTarget(null)
                setUploadModalOpen(true)
              }}
            >
              登记并上传镜像
            </Button>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !images ? (
        <LoadingState message="正在读取项目镜像…" />
      ) : !images || images.length === 0 ? (
        <EmptyState
          title="该项目下暂无镜像"
          description="上传支持 BIOS 和 virtio 的磁盘镜像，或使用 ISO 通过控制台安装系统。"
          action={
            <Button
              variant="contained"
              startIcon={<UploadIcon />}
              onClick={() => setUploadModalOpen(true)}
            >
              上传第一个镜像
            </Button>
          }
        />
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small" sx={{ minWidth: 780 }}>
            <TableHead>
              <TableRow>
                <TableCell>名称 / ID</TableCell>
                <TableCell>状态</TableCell>
                <TableCell>大小</TableCell>
                <TableCell>SHA-256 校验和</TableCell>
                <TableCell>创建时间</TableCell>
                <TableCell align="right">操作</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {images.map((img) => (
                <TableRow key={img.id} hover>
                  <TableCell>
                    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center" }}>
                      <AlbumOutlinedIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {img.name}
                      </Typography>
                      <Chip
                        size="small"
                        variant="outlined"
                        label={(img.spec.image_format || 'raw').toUpperCase()}
                        sx={{ height: 20, fontSize: '0.7rem' }}
                      />
                    </Stack>
                    <code className="mono-id">{img.id}</code>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <ResourceStatusBadge status={img.status} operation={img.operation} />
                    {img.error && (
                      <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5, whiteSpace: 'normal', maxWidth: 220 }}>
                        {img.error}
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Typography variant="body2">{formatBytes(img.spec.size_bytes)}</Typography>
                    <code className="mono-id">{img.spec.size_bytes} B</code>
                  </TableCell>
                  <TableCell sx={{ maxWidth: 220 }}>
                    {img.sha256 ? (
                      <Box
                        component="code"
                        className="mono-id"
                        title={img.sha256}
                        sx={{
                          display: 'block',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {img.sha256}
                      </Box>
                    ) : (
                      <Typography variant="body2" color="text.secondary">
                        —
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Typography variant="body2" color="text.secondary">
                      {formatTime(img.created_at)}
                    </Typography>
                  </TableCell>
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                    <Stack direction="row" spacing={0.75} sx={{ justifyContent: "flex-end" }}>
                      {img.status === 'awaiting_upload' && (
                        <Button
                          size="small"
                          variant="contained"
                          startIcon={<UploadIcon fontSize="small" />}
                          onClick={() => {
                            setReuploadTarget(img)
                            setImageName(img.name)
                            setFormError(null)
                            setUploadModalOpen(true)
                          }}
                        >
                          上传文件
                        </Button>
                      )}
                      {img.status === 'ready' && (
                        <Button
                          size="small"
                          variant="outlined"
                          color="secondary"
                          startIcon={<DownloadIcon fontSize="small" />}
                          disabled={busyId === img.id}
                          onClick={() => void handleDownload(img)}
                        >
                          下载
                        </Button>
                      )}
                      {img.status === 'error' && (
                        <Button
                          size="small"
                          variant="outlined"
                          color="warning"
                          startIcon={<ReplayIcon fontSize="small" />}
                          disabled={busyId === img.id}
                          onClick={() => void handleRetry(img)}
                        >
                          重试
                        </Button>
                      )}
                      <Button
                        size="small"
                        variant="outlined"
                        color="error"
                        startIcon={<DeleteOutlineIcon fontSize="small" />}
                        disabled={busyId === img.id || img.status === 'uploading'}
                        onClick={() => void handleDelete(img)}
                      >
                        {img.operation === 'snapshot' && img.status === 'pending'
                          ? '取消快照'
                          : '删除'}
                      </Button>
                    </Stack>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <Modal
        open={uploadModalOpen}
        title={reuploadTarget ? `上传镜像数据: ${reuploadTarget.name}` : '登记并上传镜像'}
        onClose={resetUploadModal}
      >
        <Box component="form" onSubmit={handleRegisterAndUpload}>
          <Stack spacing={2}>
            {formError && (
              <Alert severity="error" role="alert">
                {formError}
              </Alert>
            )}

            {!reuploadTarget ? (
              <TextField
                id="img-name"
                label="镜像名称"
                value={imageName}
                onChange={(e) => setImageName(e.target.value)}
                placeholder="例如 ubuntu-24.04"
                disabled={uploading}
                required
              />
            ) : (
              <Alert severity="info">
                已登记镜像 ID: <code className="mono-id">{reuploadTarget.id}</code> · 期望大小:{' '}
                <strong>{reuploadTarget.spec.size_bytes}</strong> 字节
              </Alert>
            )}

            <Box>
              <InputLabel htmlFor="img-file" shrink sx={{ mb: 0.75, fontSize: '0.85rem' }}>
                选择镜像文件
              </InputLabel>
              <Paper
                variant="outlined"
                sx={{ p: 1.5, bgcolor: '#f8fafc', borderStyle: 'dashed' }}
              >
                <input
                  id="img-file"
                  type="file"
                  disabled={uploading}
                  onChange={(e) => {
                    const f = e.target.files?.[0] ?? null
                    setFile(f)
                    if (f && !reuploadTarget) {
                      const ext = f.name.split('.').pop()?.toLowerCase()
                      setFormat(
                        [...diskFormats, 'iso'].includes(ext ?? '')
                          ? (ext as ImageFormat)
                          : 'raw',
                      )
                    }
                    if (f && !reuploadTarget && !imageName) {
                      setImageName(f.name.replace(/\.(raw|img|qcow2|vhdx|vmdk|iso)$/i, ''))
                    }
                  }}
                />
                {file && (
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 0.75 }}>
                    已选文件: <strong>{file.name}</strong> ({file.size} 字节 / {formatBytes(file.size)})
                  </Typography>
                )}
              </Paper>
            </Box>

            <TextField
              id="img-format"
              select
              label="镜像格式"
              value={reuploadTarget ? reuploadTarget.spec.image_format || 'raw' : format}
              disabled={uploading || !!reuploadTarget}
              onChange={(e) => setFormat(e.target.value as ImageFormat)}
              slotProps={{ inputLabel: { shrink: true } }}
            >
              {[...diskFormats, 'iso'].map((f) => (
                <MenuItem key={f} value={f}>
                  {f.toUpperCase()}
                </MenuItem>
              ))}
            </TextField>

            {progress && (
              <Box>
                <Stack direction="row" sx={{ justifyContent: "space-between", mb: 0.75 }}>
                  <Typography variant="body2">{uploadPhaseText || '上传中…'}</Typography>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {progress.percent}% ({formatBytes(progress.loaded)} / {formatBytes(progress.total)})
                  </Typography>
                </Stack>
                <LinearProgress
                  variant="determinate"
                  value={progress.percent}
                  sx={{ height: 8, borderRadius: 4 }}
                />
              </Box>
            )}

            {!progress && uploadPhaseText && (
              <Typography variant="body2" color="text.secondary">
                {uploadPhaseText}
              </Typography>
            )}

            <Stack direction="row" sx={{ justifyContent: "flex-end" }} spacing={1}>
              <Button variant="outlined" color="secondary" onClick={resetUploadModal}>
                {uploading ? '取消上传' : '关闭'}
              </Button>
              <Button type="submit" variant="contained" disabled={uploading || !file}>
                {uploading ? '上传处理中…' : '开始上传'}
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Modal>
    </Box>
  )
}
