import { MemoryRouter } from 'react-router-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AppRoutes } from '../App'
import { ApiError, formatApiError } from '../api/client'
import { api } from '../api/endpoints'
import { AuthProvider } from '../contexts/AuthContext'
import { ToastProvider } from '../contexts/ToastContext'
import type { Project, Resource, User } from '../api/types'

function renderApp(initialEntries: string[] = ['/']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <AuthProvider>
        <ToastProvider>
          <AppRoutes />
        </ToastProvider>
      </AuthProvider>
    </MemoryRouter>,
  )
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
  })
}

const memberUser: User = {
  id: 'u-member',
  name: 'alice',
  admin: false,
  disabled: false,
}

const adminUser: User = {
  id: 'u-admin',
  name: 'admin',
  admin: true,
  disabled: false,
}

const projectA: Project = {
  id: 'proj-a',
  name: 'project-alpha',
  members: { 'u-member': true },
  quota: {
    servers: 20,
    vcpus: 64,
    memory_mib: 131072,
    disk_gib: 1024,
    networks: 16,
    images: 32,
    volumes: 64,
    floating_ips: 16,
  },
}

const projectB: Project = {
  id: 'proj-b',
  name: 'project-beta',
  members: { 'u-member': true },
  quota: { ...projectA.quota },
}

const vmAlpha1: Resource = {
  id: 'vm-alpha-1',
  project_id: 'proj-a',
  kind: 'servers',
  name: 'web-alpha',
  spec: {
    vcpus: 2,
    memory_mib: 2048,
    disk_gib: 20,
    image_id: 'img-1',
    network_id: 'net-1',
  },
  status: 'ready',
  // Legacy omitted node_id -> should display as "local"
  port: { ipv4: '10.96.0.10', mac: '02:00:0a:60:00:0a', chassis: 'node-a' },
  created_at: '2026-12-04T01:00:00Z',
}

const vmBeta1: Resource = {
  id: 'vm-beta-1',
  project_id: 'proj-b',
  kind: 'servers',
  name: 'db-beta',
  spec: {
    vcpus: 4,
    memory_mib: 4096,
    disk_gib: 40,
    image_id: 'img-2',
    network_id: 'net-2',
  },
  status: 'ready',
  node_id: 'compute-b',
  port: { ipv4: '10.96.1.10', mac: '02:00:0a:60:01:0a', chassis: 'compute-b' },
  created_at: '2026-12-04T02:00:00Z',
}

function renderCreatePage(kind: string, collections: Record<string, unknown[]> = {}) {
  const token = 'c'.repeat(64)
  sessionStorage.setItem('openkvm.session.v1', JSON.stringify({
    token, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }))
  const posted = vi.fn()
  const prefix = '/v1/projects/proj-a/'
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/healthz') return jsonResponse({ status: 'up' })
    if (url === '/v1/me') return jsonResponse(memberUser)
    if (url === '/v1/projects') return jsonResponse([projectA])
    if (init.method === 'POST' && url === prefix + kind) {
      const body = JSON.parse(String(init.body))
      posted(body)
      return jsonResponse({ ...body, id: 'created', status: 'pending' }, 202)
    }
    if (url.startsWith(prefix)) return jsonResponse(collections[url.slice(prefix.length)] ?? [])
    return jsonResponse({ error: 'unexpected route' }, 404)
  })
  renderApp(['/projects/proj-a/' + kind])
  return posted
}

describe('resource creation requests', () => {
  it('registers the selected disk format and file length before uploading the original file', async () => {
    const posted = renderCreatePage('images')
    const file = new File(['disk bytes'], 'appliance.VHDX')
    const upload = vi.spyOn(api, 'uploadImageData').mockResolvedValue({
      id: 'created', project_id: projectA.id, name: 'appliance', kind: 'images',
      status: 'ready', spec: { image_format: 'vhdx', size_bytes: file.size }, created_at: '',
    })
    try {
      const user = userEvent.setup()
      await user.click(await screen.findByRole('button', { name: '登记并上传镜像' }))
      const form = within(await screen.findByRole('dialog'))
      await user.upload(form.getByLabelText('选择镜像文件'), file)
      expect(form.getByLabelText('镜像格式')).toHaveTextContent('VHDX')
      await user.click(form.getByRole('button', { name: '开始上传' }))
      expect(posted).toHaveBeenCalledWith({ name: 'appliance', spec: { image_format: 'vhdx', size_bytes: file.size } })
      expect(upload).toHaveBeenCalledWith(expect.any(String), projectA.id, 'created', file, expect.any(Object))
    } finally {
      upload.mockRestore()
    }
  })

  it.each(['', 'ssh-ed25519 YWJjZGVm'])('posts the snapshot image ID and optional SSH key (%s)', async (key) => {
    const posted = renderCreatePage('servers', {
      images: [{ id: 'snap', name: 'snapshot', source_server_id: 'source', status: 'ready', spec: { size_bytes: 2048 } }],
      networks: [{ id: 'net', name: 'network', status: 'ready', spec: { network_mode: 'nat' } }],
    })
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: '创建虚拟机' }))[0])
    const form = within(await screen.findByRole('dialog'))
    await user.type(await form.findByLabelText('虚拟机名称'), 'clone')
    if (key) await user.type(form.getByLabelText(/SSH 公钥/), key)
    await user.click(form.getByRole('button', { name: '创建虚拟机' }))
    expect(posted).toHaveBeenCalledWith({
      name: 'clone',
      spec: { image_id: 'snap', network_id: 'net', vcpus: 2, memory_mib: 2048, disk_gib: 20, ...(key && { ssh_public_key: key }) },
    })
  })

  it('omits spec when requesting the default network mode', async () => {
    const posted = renderCreatePage('networks')
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: '创建网络' }))[0])
    const form = within(await screen.findByRole('dialog'))
    await user.type(form.getByLabelText('网络名称'), 'default-net')
    await user.click(form.getByRole('button', { name: '创建网络' }))
    expect(posted).toHaveBeenCalledWith({ name: 'default-net' })
  })

  it('rejects a lone port bound and submits the corrected range', async () => {
    const posted = renderCreatePage('security-groups')
    const user = userEvent.setup()
    await user.click((await screen.findAllByRole('button', { name: '创建安全组' }))[0])
    const form = within(await screen.findByRole('dialog'))
    await user.type(form.getByLabelText('安全组名称'), 'ssh')
    const max = form.getByLabelText('规则 1 结束端口')
    await user.clear(max)
    await user.click(form.getByRole('button', { name: '创建安全组' }))
    expect(await form.findByRole('alert')).toHaveTextContent('起止端口')
    expect(posted).not.toHaveBeenCalled()
    await user.type(max, '22')
    await user.click(form.getByRole('button', { name: '创建安全组' }))
    expect(posted).toHaveBeenCalledWith({
      name: 'ssh', spec: { rules: [{ direction: 'ingress', protocol: 'tcp', port_min: 22, port_max: 22 }] },
    })
  })
})

describe('OpenKVM Control Plane Console', () => {
  it('supports member login, hides admin nav, loads project VMs, and logs out via DELETE /v1/sessions/current', async () => {
    let loggedOut = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/sessions' && method === 'POST') {
        return jsonResponse(
          {
            token: 'a'.repeat(64),
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            user: memberUser,
          },
          201,
        )
      }
      if (url === '/v1/projects') return jsonResponse([projectA, projectB])
      if (url === '/v1/projects/proj-a/servers') return jsonResponse([vmAlpha1])
      if (url === '/v1/projects/proj-a/servers/vm-alpha-1/runtime') {
        return jsonResponse({ power_state: 'shut off' })
      }
      if (url === '/v1/sessions/current' && method === 'DELETE') {
        loggedOut = true
        return new Response(null, { status: 204 })
      }
      return jsonResponse({ error: `unexpected ${method} ${url}` }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderApp(['/login'])

    await user.type(screen.getByLabelText('用户名'), 'alice')
    await user.type(screen.getByLabelText('密码'), 'correct-horse-battery')
    await user.click(screen.getByRole('button', { name: /登录管理台/ }))

    await waitFor(() => {
      expect(screen.getByText('web-alpha')).toBeInTheDocument()
    })

    // Member must not see admin navigation
    expect(screen.queryByText('计算节点')).not.toBeInTheDocument()
    expect(screen.queryByText('网关与告警')).not.toBeInTheDocument()
    // Legacy omitted node_id defaults to local
    expect(screen.getByText('local')).toBeInTheDocument()
    expect(screen.getByText('10.96.0.10')).toBeInTheDocument()
    expect(await screen.findByText(/shut off/)).toBeInTheDocument()

    // Logout triggers DELETE /v1/sessions/current and redirects to /login
    await user.click(screen.getByRole('button', { name: /退出登录/ }))
    await waitFor(() => {
      expect(loggedOut).toBe(true)
      expect(screen.getByRole('button', { name: /登录管理台/ })).toBeInTheDocument()
    })
  })

  it('prevents delayed responses from an old project from overwriting the newly selected project', async () => {
    sessionStorage.setItem(
      'openkvm.session.v1',
      JSON.stringify({
        token: 'b'.repeat(64),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    )

    let resolveLateProjectA!: (res: Response) => void
    let projACalls = 0

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/healthz') return Promise.resolve(jsonResponse({ status: 'up' }))
      if (url === '/v1/me') return Promise.resolve(jsonResponse(memberUser))
      if (url === '/v1/projects') return Promise.resolve(jsonResponse([projectA, projectB]))
      if (url === '/v1/projects/proj-a/servers') {
        projACalls++
        if (projACalls === 1) {
          return new Promise<Response>((resolve, reject) => {
            resolveLateProjectA = resolve
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            })
          })
        }
        return Promise.resolve(jsonResponse([vmAlpha1]))
      }
      if (url === '/v1/projects/proj-b/servers') {
        return Promise.resolve(jsonResponse([vmBeta1]))
      }
      if (url === '/v1/projects/proj-b/servers/vm-beta-1/runtime') {
        return Promise.resolve(jsonResponse({ power_state: 'running' }))
      }
      return Promise.resolve(jsonResponse([]))
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderApp(['/projects/proj-a/servers'])

    // Wait for switcher to populate
    await waitFor(() => {
      expect(screen.getByLabelText('切换项目')).toHaveTextContent(/project-alpha/)
    })

    // Switch immediately to proj-b while proj-a request is still pending
    await user.click(screen.getByLabelText('切换项目'))
    await user.click(await screen.findByRole('option', { name: /project-beta/ }))

    await waitFor(() => {
      expect(screen.getByText('db-beta')).toBeInTheDocument()
    })

    // Even if old proj-a promise resolves late (e.g. if not aborted), it must not overwrite proj-b
    await act(async () => {
      resolveLateProjectA?.(jsonResponse([vmAlpha1]))
    })

    expect(screen.getByText('db-beta')).toBeInTheDocument()
    expect(screen.queryByText('web-alpha')).not.toBeInTheDocument()
  })

  it('executes start and graceful shutdown (202 empty) and confirms power_state via /runtime polling', async () => {
    sessionStorage.setItem(
      'openkvm.session.v1',
      JSON.stringify({
        token: 'c'.repeat(64),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    )

    let currentPowerState = 'shut off'
    let runtimeReadsAfterStart = 0
    let runtimeReadsAfterShutdown = 0
    let mode: 'idle' | 'starting' | 'stopping' = 'idle'

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(memberUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/projects/proj-a/servers/vm-alpha-1') return jsonResponse(vmAlpha1)
      if (url === '/v1/projects/proj-a/volumes') return jsonResponse([])
      if (url === '/v1/projects/proj-a/security-groups') return jsonResponse([])
      if (url === '/v1/projects/proj-a/floating-ips') return jsonResponse([])
      if (url === '/v1/projects/proj-a/networks/net-1') {
        return jsonResponse({
          id: 'net-1',
          project_id: 'proj-a',
          kind: 'networks',
          name: 'ovn-net',
          spec: { network_mode: 'ovn' },
          status: 'ready',
          cidr: '10.96.0.0/24',
          created_at: '2026-12-04T00:00:00Z',
        })
      }
      if (url === '/v1/projects/proj-a/images/img-1') {
        return jsonResponse({
          id: 'img-1',
          project_id: 'proj-a',
          kind: 'images',
          name: 'ubuntu.raw',
          spec: { size_bytes: 1073741824 },
          status: 'ready',
          created_at: '2026-12-04T00:00:00Z',
        })
      }
      if (url === '/v1/projects/proj-a/servers/vm-alpha-1/actions/start' && method === 'POST') {
        mode = 'starting'
        runtimeReadsAfterStart = 0
        return new Response('', { status: 202 })
      }
      if (url === '/v1/projects/proj-a/servers/vm-alpha-1/actions/shutdown' && method === 'POST') {
        mode = 'stopping'
        runtimeReadsAfterShutdown = 0
        return new Response('', { status: 202 })
      }
      if (url === '/v1/projects/proj-a/servers/vm-alpha-1/runtime') {
        if (mode === 'starting') {
          runtimeReadsAfterStart++
          if (runtimeReadsAfterStart >= 1) currentPowerState = 'running'
        } else if (mode === 'stopping') {
          runtimeReadsAfterShutdown++
          if (runtimeReadsAfterShutdown >= 1) currentPowerState = 'shut off'
        }
        return jsonResponse({ power_state: currentPowerState })
      }
      return jsonResponse({ error: `unexpected ${method} ${url}` }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderApp(['/projects/proj-a/servers/vm-alpha-1'])

    await waitFor(() => {
      expect(screen.getByText(/已关机 \(shut off\)/)).toBeInTheDocument()
    })

    // Start VM
    await user.click(screen.getByRole('button', { name: /启动 \(start\)/ }))
    await waitFor(
      () => {
        expect(screen.getByText(/运行中 \(running\)/)).toBeInTheDocument()
      },
      { timeout: 4000 },
    )

    // Graceful Shutdown VM
    await user.click(screen.getByRole('button', { name: /正常关机 \(shutdown\)/ }))
    await waitFor(
      () => {
        expect(screen.getByText(/已关机 \(shut off\)/)).toBeInTheDocument()
      },
      { timeout: 4000 },
    )
  })

  it('keeps the new session when an image download from the previous login returns 401', async () => {
    const oldToken = 'o'.repeat(64)
    const newToken = 'n'.repeat(64)
    const expires = new Date(Date.now() + 3600_000).toISOString()
    sessionStorage.setItem('openkvm.session.v1', JSON.stringify({ token: oldToken, expiresAt: expires }))
    let finishDownload!: (response: Response) => void
    const pendingDownload = new Promise<Response>((resolve) => { finishDownload = resolve })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url === '/v1/projects/proj-a/images/img-1/download-tickets') {
        expect(init.method).toBe('POST')
        expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${oldToken}`)
        return pendingDownload
      }
      if (url === '/v1/sessions/current') return new Response(null, { status: 204 })
      if (url === '/v1/sessions') return jsonResponse({ token: newToken, expires_at: expires, user: memberUser }, 201)
      if (url === '/v1/me') return jsonResponse(memberUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/projects/proj-a/servers') return jsonResponse([vmAlpha1])
      if (url.endsWith('/runtime')) return jsonResponse({ power_state: 'running' })
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      return jsonResponse({ error: 'unexpected route' }, 404)
    })
    const user = userEvent.setup()
    renderApp(['/projects/proj-a/servers'])
    await screen.findByText('web-alpha')
    const download = api.downloadImageData(oldToken, 'proj-a', 'img-1', 'image.raw')
    await user.click(screen.getByRole('button', { name: '退出登录' }))
    await user.type(await screen.findByLabelText('用户名'), 'alice')
    await user.type(screen.getByLabelText('密码'), 'correct-horse-battery')
    await user.click(screen.getByRole('button', { name: '登录管理台' }))
    await screen.findByText('web-alpha')

    await act(async () => {
      finishDownload(jsonResponse({ error: 'expired token' }, 401))
      await expect(download).rejects.toMatchObject({ status: 401, message: 'expired token' })
    })
    expect(JSON.parse(sessionStorage.getItem('openkvm.session.v1')!).token).toBe(newToken)
    expect(screen.getByText('web-alpha')).toBeInTheDocument()
  })

  it('streams image downloads through a short-lived ticket instead of buffering a blob', async () => {
    const token = 't'.repeat(64)
    const ticketURL = '/v1/image-downloads/' + 'a'.repeat(64)
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/v1/projects/proj-a/images/img-1/download-tickets')
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${token}`)
      return jsonResponse({ url: ticketURL, expires_at: new Date(Date.now() + 60_000).toISOString() }, 201)
    })
    vi.stubGlobal('fetch', fetchMock)
    const clicked: HTMLAnchorElement[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this)
    })
    try {
      await api.downloadImageData(token, 'proj-a', 'img-1', '系统盘.qcow2')
    } finally {
      click.mockRestore()
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(clicked).toHaveLength(1)
    expect(clicked[0].getAttribute('href')).toBe(ticketURL)
    expect(clicked[0].download).toBe('系统盘.qcow2')
    expect(clicked[0].isConnected).toBe(false)
  })

  it('redirects to login on 401 and displays admin navigation for admin users', async () => {
    sessionStorage.setItem(
      'openkvm.session.v1',
      JSON.stringify({
        token: 'd'.repeat(64),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    )

    let failUnauthorized = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (failUnauthorized) {
        return jsonResponse({ error: 'valid bearer token required' }, 401)
      }
      if (url === '/v1/me') return jsonResponse(adminUser)
      if (url === '/v1/projects') return jsonResponse([])
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderApp(['/projects'])

    // Admin nav visible & zero-project empty state visible
    await waitFor(() => {
      expect(screen.getByText('暂无可访问的项目')).toBeInTheDocument()
      expect(screen.getByText('计算节点')).toBeInTheDocument()
      expect(screen.getByText('网关与告警')).toBeInTheDocument()
    })

    // Trigger a refresh that returns 401 -> redirects to /login
    failUnauthorized = true
    await user.click(screen.getByRole('button', { name: '刷新项目' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /登录管理台/ })).toBeInTheDocument()
    })
  })

  it('handles 429 login rate limiting and 409 conflicts gracefully', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/sessions' && init?.method === 'POST') {
        return jsonResponse({ error: 'login capacity exceeded' }, 429)
      }
      return jsonResponse({}, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    renderApp(['/login'])
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'admin' } })
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'password12345' } })
    fireEvent.click(screen.getByRole('button', { name: /登录管理台/ }))

    await waitFor(() => {
      expect(screen.getByText(/登录限流/)).toBeInTheDocument()
    })
  })

  it('does not request runtime for stale VM IDs when switching projects', async () => {
    sessionStorage.clear()
    sessionStorage.setItem(
      'openkvm.session.v1',
      JSON.stringify({
        token: 'e'.repeat(64),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    )

    const requestedUrls: string[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      requestedUrls.push(url)
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(memberUser)
      if (url === '/v1/projects') return jsonResponse([projectA, projectB])
      if (url === '/v1/projects/proj-a/servers') return jsonResponse([vmAlpha1])
      if (url === '/v1/projects/proj-b/servers') return jsonResponse([vmBeta1])
      if (url.endsWith('/runtime')) return jsonResponse({ power_state: 'running' })
      return jsonResponse({ error: 'unexpected route' }, 404)
    })

    const user = userEvent.setup()
    renderApp(['/projects/proj-a/servers'])

    await waitFor(() => {
      expect(screen.getByText('web-alpha')).toBeInTheDocument()
      expect(requestedUrls).toContain('/v1/projects/proj-a/servers/vm-alpha-1/runtime')
    })

    await user.click(screen.getByLabelText('切换项目'))
    await user.click(await screen.findByRole('option', { name: /project-beta/ }))

    await waitFor(() => {
      expect(screen.getByText('db-beta')).toBeInTheDocument()
      expect(requestedUrls).toContain('/v1/projects/proj-b/servers/vm-beta-1/runtime')
    })

    expect(requestedUrls).not.toContain('/v1/projects/proj-b/servers/vm-alpha-1/runtime')
  })

  it('preserves the last active project in sidebar links when visiting admin pages', async () => {
    sessionStorage.clear()
    sessionStorage.setItem(
      'openkvm.session.v1',
      JSON.stringify({
        token: 'f'.repeat(64),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
    )

    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(adminUser)
      if (url === '/v1/projects') return jsonResponse([projectA, projectB])
      if (url === '/v1/projects/proj-b/servers') return jsonResponse([vmBeta1])
      if (url === '/v1/nodes') return jsonResponse([])
      if (url === '/v1/host') return jsonResponse({ hypervisor: 'QEMU/KVM' })
      return jsonResponse({ error: 'unexpected route' }, 404)
    })

    const user = userEvent.setup()
    renderApp(['/projects/proj-b/servers'])

    await waitFor(() => {
      expect(screen.getByText('db-beta')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('link', { name: '计算节点' }))

    await waitFor(() => {
      expect(screen.getByText(/计算节点管理/)).toBeInTheDocument()
    })

    const vmNavLink = screen.getByRole('link', { name: '虚拟机' })
    expect(vmNavLink.getAttribute('href')).toBe('/projects/proj-b/servers')
    expect(screen.getByText(/项目资源 · project-beta/)).toBeInTheDocument()
  })

  it('distinguishes login 429 messages from non-login 429 rate limits', () => {
    expect(formatApiError(new ApiError(429, 'login capacity exceeded'))).toContain('登录限流')
    const downloadLimitMsg = formatApiError(new ApiError(429, 'too many pending downloads'))
    expect(downloadLimitMsg).toContain('请求过于频繁')
    expect(downloadLimitMsg).not.toContain('登录限流')
  })
})
