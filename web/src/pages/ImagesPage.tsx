import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  Disc,
  Download,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react'
import { api } from '../api/endpoints'
import { ApiError, formatApiError, isAbortError } from '../api/client'
import { diskFormats, type ImageFormat, type Resource } from '../api/types'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from '../contexts/ToastContext'
import { useScopedQuery } from '../hooks/useScopedQuery'
import { ResourceStatusBadge } from '../components/Badges'
import { EmptyState, ErrorBanner, LoadingState } from '../components/EmptyState'
import { Modal } from '../components/Modal'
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
      await api.downloadImageData(token, projectId, img.id, `${img.name || img.id}.${img.spec.image_format || 'raw'}`)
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
      // Poll until 404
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
    <div className="page">
      <div className="page-header">
        <div>
          <h1>镜像管理</h1>
          <p className="text-muted">
            上传独立磁盘镜像或可引导的 ISO 安装介质。关机后的系统盘可在虚拟机详情中封装并下载。
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void reload()}
            disabled={loading}
          >
            <RefreshCw size={15} className={loading ? 'spin' : ''} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setReuploadTarget(null)
              setUploadModalOpen(true)
            }}
          >
            <Plus size={15} />
            <span>登记并上传镜像</span>
          </button>
        </div>
      </div>

      <ErrorBanner error={error} onRetry={() => void reload()} />

      {loading && !images ? (
        <LoadingState message="正在读取项目镜像…" />
      ) : !images || images.length === 0 ? (
        <EmptyState
          title="该项目下暂无镜像"
          description="上传支持 BIOS 和 virtio 的磁盘镜像，或使用 ISO 通过控制台安装系统。"
          action={
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setUploadModalOpen(true)}
            >
              <Upload size={15} />
              <span>上传第一个镜像</span>
            </button>
          }
        />
      ) : (
        <div className="table-card">
          <table className="data-table">
            <thead>
              <tr>
                <th>名称 / ID</th>
                <th>状态</th>
                <th>大小</th>
                <th>SHA-256 校验和</th>
                <th>创建时间</th>
                <th className="text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {images.map((img) => (
                <tr key={img.id}>
                  <td>
                    <div className="row-title">
                      <Disc size={15} />
                      <strong>{img.name}</strong>
                      <span>{(img.spec.image_format || 'raw').toUpperCase()}</span>
                    </div>
                    <code className="mono-id">{img.id}</code>
                  </td>
                  <td>
                    <ResourceStatusBadge status={img.status} operation={img.operation} />
                    {img.error && <div className="inline-error">{img.error}</div>}
                  </td>
                  <td>
                    <div>{formatBytes(img.spec.size_bytes)}</div>
                    <code className="mono-id text-muted">{img.spec.size_bytes} B</code>
                  </td>
                  <td>
                    {img.sha256 ? (
                      <code className="mono-id hash-cell" title={img.sha256}>
                        {img.sha256}
                      </code>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </td>
                  <td className="text-muted">{formatTime(img.created_at)}</td>
                  <td className="text-right">
                    <div className="row-actions">
                      {img.status === 'awaiting_upload' && (
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          onClick={() => {
                            setReuploadTarget(img)
                            setImageName(img.name)
                            setFormError(null)
                            setUploadModalOpen(true)
                          }}
                        >
                          <Upload size={12} />
                          <span>上传文件</span>
                        </button>
                      )}
                      {img.status === 'ready' && (
                        <button
                          type="button"
                          className="btn btn-xs btn-secondary"
                          disabled={busyId === img.id}
                          onClick={() => void handleDownload(img)}
                        >
                          <Download size={12} />
                          <span>下载</span>
                        </button>
                      )}
                      {img.status === 'error' && (
                        <button
                          type="button"
                          className="btn btn-xs btn-warning"
                          disabled={busyId === img.id}
                          onClick={() => void handleRetry(img)}
                        >
                          <RotateCcw size={12} />
                          <span>重试</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-xs btn-danger-outline"
                        disabled={busyId === img.id || img.status === 'uploading'}
                        onClick={() => void handleDelete(img)}
                      >
                        <Trash2 size={12} />
                        <span>
                          {img.operation === 'snapshot' && img.status === 'pending'
                            ? '取消快照'
                            : '删除'}
                        </span>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={uploadModalOpen}
        title={reuploadTarget ? `上传镜像数据: ${reuploadTarget.name}` : '登记并上传镜像'}
        onClose={resetUploadModal}
      >
        <form onSubmit={handleRegisterAndUpload} className="stack-form">
          {formError && (
            <div className="alert-banner alert-danger" role="alert">
              <div>{formError}</div>
            </div>
          )}

          {!reuploadTarget ? (
            <div className="field">
              <label htmlFor="img-name">镜像名称</label>
              <input
                id="img-name"
                type="text"
                value={imageName}
                onChange={(e) => setImageName(e.target.value)}
                placeholder="例如 ubuntu-24.04"
                disabled={uploading}
                required
              />
            </div>
          ) : (
            <div className="hint-box">
              已登记镜像 ID: <code className="mono-id">{reuploadTarget.id}</code> · 期望大小:{' '}
              <strong>{reuploadTarget.spec.size_bytes}</strong> 字节
            </div>
          )}

          <div className="field">
            <label htmlFor="img-file">选择镜像文件</label>
            <input
              id="img-file"
              type="file"
              disabled={uploading}
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null
                setFile(f)
                if (f && !reuploadTarget) {
                  const ext = f.name.split('.').pop()?.toLowerCase()
                  setFormat([...diskFormats, 'iso'].includes(ext ?? '') ? ext as ImageFormat : 'raw')
                }
                if (f && !reuploadTarget && !imageName) {
                  setImageName(f.name.replace(/\.(raw|img|qcow2|vhdx|vmdk|iso)$/i, ''))
                }
              }}
            />
            {file && (
              <div className="text-muted">
                已选文件: <strong>{file.name}</strong> ({file.size} 字节 / {formatBytes(file.size)})
              </div>
            )}
          </div>

          <div className="field">
            <label htmlFor="img-format">镜像格式</label>
            <select id="img-format" value={reuploadTarget ? reuploadTarget.spec.image_format || 'raw' : format}
              disabled={uploading || !!reuploadTarget} onChange={e => setFormat(e.target.value as ImageFormat)}>
              {[...diskFormats, 'iso'].map(f => <option key={f} value={f}>{f.toUpperCase()}</option>)}
            </select>
          </div>
          {progress && (
            <div className="upload-progress">
              <div className="quota-top">
                <span>{uploadPhaseText || '上传中…'}</span>
                <span>
                  {progress.percent}% ({formatBytes(progress.loaded)} / {formatBytes(progress.total)})
                </span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${progress.percent}%` }} />
              </div>
            </div>
          )}

          {!progress && uploadPhaseText && <p className="text-muted">{uploadPhaseText}</p>}

          <div className="modal-actions-end">
            <button type="button" className="btn btn-secondary" onClick={resetUploadModal}>
              {uploading ? '取消上传' : '关闭'}
            </button>
            <button type="submit" className="btn btn-primary" disabled={uploading || !file}>
              {uploading ? '上传处理中…' : '开始上传'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  )
}
