export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export interface RequestOptions extends Omit<RequestInit, 'body'> {
  token?: string
  json?: unknown
  skipUnauthorizedHandler?: boolean
}

type UnauthorizedHandler = (requestToken: string) => void
let unauthorizedHandler: UnauthorizedHandler | null = null

export function setUnauthorizedHandler(fn: UnauthorizedHandler | null) {
  unauthorizedHandler = fn
}

function responseError(status: number, statusText: string, raw: string, token?: string) {
  let message = raw || statusText || `HTTP ${status}`
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.error === 'string' && parsed.error) message = parsed.error
  } catch {
    // An upstream proxy may return plain text instead of the API's JSON error.
  }
  if (status === 401 && token) unauthorizedHandler?.(token)
  return new ApiError(status, message)
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

export function formatApiError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.status) {
      case 401:
        return `会话已失效 (${err.message})`
      case 403:
        return `权限不足: ${err.message}`
      case 404:
        return `资源不存在或项目访问权限已变更: ${err.message}`
      case 409:
        return `状态或容量冲突: ${err.message}`
      case 413:
        return `请求体或镜像大小超出限制: ${err.message}`
      case 422:
        return `节点校验未通过: ${err.message}`
      case 429:
        return err.message.toLowerCase().includes('login')
          ? `请求过于频繁（登录限流），请稍后重试: ${err.message}`
          : `请求过于频繁，请稍后重试: ${err.message}`
      case 503:
        return `控制端或宿主机服务暂不可用 (503): ${err.message}`
      default:
        return err.message
    }
  }
  if (err instanceof Error) {
    return err.message
  }
  return '未知错误'
}

export async function request<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { token, json, skipUnauthorizedHandler, headers: initHeaders, ...rest } = options
  const headers = new Headers(initHeaders)
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }
  let body: BodyInit | undefined
  if (json !== undefined) {
    headers.set('Content-Type', 'application/json')
    body = JSON.stringify(json)
  }

  const response = await fetch(path, { ...rest, headers, body })
  const raw = await response.text()

  if (!response.ok) {
    throw responseError(response.status, response.statusText, raw, skipUnauthorizedHandler ? undefined : token)
  }

  if (!raw) {
    return undefined as T
  }
  return JSON.parse(raw) as T
}

export interface UploadProgress {
  loaded: number
  total: number
  percent: number
}

export function uploadBinaryWithProgress<T>(
  path: string,
  token: string,
  file: File,
  options: {
    signal?: AbortSignal
    onProgress?: (progress: UploadProgress) => void
  } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', path, true)
    xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')

    const onAbort = () => {
      xhr.abort()
    }
    if (options.signal) {
      if (options.signal.aborted) {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const cleanup = () => {
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort)
      }
    }

    xhr.upload.onprogress = (event) => {
      const total = event.lengthComputable ? event.total : file.size
      const percent = total > 0 ? Math.min(100, Math.round((event.loaded / total) * 100)) : 0
      options.onProgress?.({ loaded: event.loaded, total, percent })
    }

    xhr.onload = () => {
      cleanup()
      const raw = xhr.responseText || ''
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve((raw ? JSON.parse(raw) : undefined) as T)
        } catch (err) {
          reject(err)
        }
        return
      }
      reject(responseError(xhr.status, xhr.statusText, raw, token))
    }

    xhr.onerror = () => {
      cleanup()
      reject(new Error('镜像上传网络连接中断'))
    }

    xhr.onabort = () => {
      cleanup()
      reject(new DOMException('The operation was aborted.', 'AbortError'))
    }

    xhr.send(file)
  })
}

// Hands a short-lived, pre-authorized URL to the browser's native download
// manager so large images stream straight to disk instead of into memory.
export function startBrowserDownload(url: string, filename: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener noreferrer'
  a.style.display = 'none'
  document.body.appendChild(a)
  try {
    a.click()
  } finally {
    a.remove()
  }
}
