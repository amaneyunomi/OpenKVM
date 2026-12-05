import { MemoryRouter } from 'react-router-dom'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { AppRoutes } from '../App'
import { buildGatewayPageQuery } from '../api/endpoints'
import { AuthProvider } from '../contexts/AuthContext'
import { ToastProvider } from '../contexts/ToastContext'
import { formatTime, parseTimestampMs } from '../utils/format'
import type {
  GatewayDashboard,
  GatewayEvent,
  NodeView,
  Project,
  Resource,
  User,
  WebhookDelivery,
} from '../api/types'

function renderWithSession(
  initialEntries: string[],
  userObj: User = memberUser,
  expiresAt: string = new Date(Date.now() + 3600_000).toISOString(),
) {
  sessionStorage.setItem(
    'openkvm.session.v1',
    JSON.stringify({
      token: 'e'.repeat(64),
      expiresAt,
    }),
  )
  return {
    userObj,
    ...render(
      <MemoryRouter initialEntries={initialEntries}>
        <AuthProvider>
          <ToastProvider>
            <AppRoutes />
          </ToastProvider>
        </AuthProvider>
      </MemoryRouter>,
    ),
  }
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

describe('OpenKVM Stage 2–4 Flows', () => {
  it('renders empty VM list and handles error VM retry', async () => {
    let retried = false
    const errVm: Resource = {
      id: 'vm-err-1',
      project_id: 'proj-a',
      kind: 'servers',
      name: 'broken-vm',
      spec: { vcpus: 1, memory_mib: 512, disk_gib: 10, image_id: 'i1', network_id: 'n1' },
      status: 'error',
      operation: 'create',
      error: 'host storage unreachable',
      created_at: '2026-12-04T00:00:00Z',
    }

    let firstList = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(memberUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/projects/proj-a/servers' && firstList) {
        firstList = false
        return jsonResponse([])
      }
      if (url === '/v1/projects/proj-a/servers') {
        return jsonResponse([
          retried ? { ...errVm, status: 'pending', error: '' } : errVm,
        ])
      }
      if (url === '/v1/projects/proj-a/servers/vm-err-1/actions/retry' && method === 'POST') {
        retried = true
        return new Response('', { status: 202 })
      }
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderWithSession(['/projects/proj-a/servers'])

    await waitFor(() => {
      expect(screen.getByText('该项目下暂无虚拟机')).toBeInTheDocument()
    })

    // Refresh loads error VM and allows retry
    await user.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => {
      expect(screen.getByText('host storage unreachable')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: /重试/ }))
    await waitFor(() => {
      expect(retried).toBe(true)
    })
  })

  it('recovers active migration view on page reload and displays rolled_back reason', async () => {
    const rolledBackVm: Resource = {
      id: 'vm-mig-1',
      project_id: 'proj-a',
      kind: 'servers',
      name: 'mig-vm',
      spec: { vcpus: 2, memory_mib: 2048, disk_gib: 20, image_id: 'i1', network_id: 'n1' },
      status: 'ready',
      node_id: 'local',
      port: { ipv4: '10.96.0.10', mac: '02:00:0a:60:00:0a', chassis: 'node-a' },
      migration: {
        id: 'mig-999',
        mode: 'live',
        source_node_id: 'local',
        target_node_id: 'compute-b',
        stage: 'rolled_back',
        message: 'destination OVN chassis duplicated',
        created_at: '2026-12-04T02:00:00Z',
        finished_at: '2026-12-04T02:00:12Z',
        udp_guard: true,
        udp_recovery: true,
      },
      created_at: '2026-12-04T00:00:00Z',
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(memberUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/projects/proj-a/servers/vm-mig-1') return jsonResponse(rolledBackVm)
      if (url === '/v1/projects/proj-a/servers/vm-mig-1/runtime') {
        return jsonResponse({ power_state: 'running' })
      }
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithSession(['/projects/proj-a/servers/vm-mig-1'])

    await waitFor(() => {
      expect(screen.getByText('mig-999')).toBeInTheDocument()
      expect(screen.getByText(/已回滚 \(rolled_back\)/)).toBeInTheDocument()
      expect(screen.getByText('destination OVN chassis duplicated')).toBeInTheDocument()
      expect(screen.getByText(/udp_guard=true/)).toBeInTheDocument()
    })
  })

  it('shows 409 conflict when attempting to release a bound floating IP', async () => {
    const boundFip: Resource = {
      id: 'fip-1',
      project_id: 'proj-a',
      kind: 'floating-ips',
      name: 'web-public',
      spec: {},
      status: 'ready',
      floating_ip: { address: '198.51.100.98', server_id: 'vm-1', network_id: 'net-1' },
      created_at: '2026-12-04T01:00:00Z',
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(memberUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/projects/proj-a/floating-ips') return jsonResponse([boundFip])
      if (url === '/v1/projects/proj-a/floating-ips/fip-1' && method === 'DELETE') {
        return jsonResponse({ error: 'unbind the floating IP before releasing it' }, 409)
      }
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderWithSession(['/projects/proj-a/floating-ips'])

    await waitFor(() => {
      expect(screen.getByText('198.51.100.98')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: /释放/ }))
    await waitFor(() => {
      expect(screen.getByText(/unbind the floating IP before releasing it/)).toBeInTheDocument()
    })
  })

  it('renders admin nodes and gateways with stale indicator, active_chassis, and webhook delivery retry', async () => {
    const nodes: NodeView[] = [
      {
        id: 'local',
        name: 'local',
        uri: 'qemu:///system',
        enabled: false,
        online: true,
        checked_at: '2026-12-04T02:00:00Z',
        total: { vcpus: 16, memory_mib: 32768 },
        reserved: { vcpus: 2, memory_mib: 2048 },
        available: { vcpus: 14, memory_mib: 30720 },
        shared_disk_available_gib: 200,
        ovn_chassis: 'compute-a',
      },
    ]

    const dashboard: GatewayDashboard = {
      ownership_monitor: 'connected',
      gateways: [
        {
          chassis: 'compute-a',
          interface: 'eno2',
          physnet: 'public',
          upstream: '198.51.100.1',
          priority: 100,
          interface_state: 'down',
          upstream_state: 'unknown',
          health: 'fault',
          fault_since: '2026-12-04T01:55:00Z',
          fault_reason: 'interface_down',
          checked_at: '2026-12-04T01:56:00Z',
          stale: true,
        },
      ],
      networks: [
        {
          project_id: 'proj-a',
          network_id: 'net-1',
          state: 'active',
          active_chassis: 'compute-b',
          observed_at: '2026-12-04T01:56:10Z',
        },
      ],
    }

    const events: GatewayEvent[] = [
      {
        id: 42,
        observed_at: '2026-12-04T01:56:10Z',
        type: 'failover',
        severity: 'warning',
        reason: 'interface_down',
        physnet: 'public',
        network_id: 'net-1',
        from_chassis: 'compute-a',
        to_chassis: 'compute-b',
      },
    ]

    const deliveries: WebhookDelivery[] = [
      {
        event_id: 42,
        event_type: 'failover',
        endpoint_id: 'ep-1',
        destination_origin: 'https://alerts.example.com',
        state: 'failed',
        created_at: '2026-12-04T01:56:10Z',
        attempts: [
          {
            started_at: '2026-12-04T01:56:11Z',
            finished_at: '2026-12-04T01:56:19Z',
            result: 'timeout',
          },
        ],
      },
    ]

    let retriedDelivery = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(adminUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/nodes') return jsonResponse(nodes)
      if (url === '/v1/host') return jsonResponse({ 'CPU model': 'x86_64' })
      if (url === '/v1/gateways') return jsonResponse(dashboard)
      if (url === '/v1/gateways/alerts') return jsonResponse(dashboard.gateways)
      if (url.startsWith('/v1/gateways/events')) return jsonResponse(events)
      if (url === '/v1/gateways/webhook') {
        return jsonResponse({ id: 'ep-1', url: 'https://alerts.example.com/hook' })
      }
      if (url.startsWith('/v1/gateways/webhook/deliveries/42/actions/retry') && method === 'POST') {
        retriedDelivery = true
        return jsonResponse({ ...deliveries[0], state: 'pending' }, 202)
      }
      if (url.startsWith('/v1/gateways/webhook/deliveries')) return jsonResponse(deliveries)
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderWithSession(['/admin/nodes'], adminUser)

    await waitFor(() => {
      expect(screen.getByText('已暂停调度')).toBeInTheDocument()
      expect(screen.getByText('在线 (online)')).toBeInTheDocument()
    })

    await user.click(screen.getByRole('link', { name: /网关与告警/ }))
    await waitFor(() => {
      expect(screen.getByText('stale=true')).toBeInTheDocument()
      expect(screen.getByText('compute-b')).toBeInTheDocument()
      expect(screen.getAllByText('#42').length).toBeGreaterThanOrEqual(2)
    })

    await user.click(screen.getByRole('button', { name: /人工重试/ }))
    await waitFor(() => {
      expect(retriedDelivery).toBe(true)
    })
  })

  it('parses variable-precision RFC 3339 timestamps and validates gateway pagination query builder', () => {
    const wholeSec = parseTimestampMs('2026-12-04T01:56:10Z')
    const milliSec = parseTimestampMs('2026-12-04T01:56:10.123Z')
    const microSec = parseTimestampMs('2026-12-04T01:56:10.123456Z')
    const nanoSec = parseTimestampMs('2026-12-04T01:56:10.123456789Z')
    const offsetMicro = parseTimestampMs('2026-12-04T09:56:10.123456+08:00')

    expect(Number.isFinite(wholeSec)).toBe(true)
    expect(milliSec - wholeSec).toBe(123)
    expect(microSec).toBe(milliSec)
    expect(nanoSec).toBe(milliSec)
    expect(offsetMicro).toBe(milliSec)
    expect(formatTime('2026-12-04T01:56:10.123456789Z')).not.toBe('2026-12-04T01:56:10.123456789Z')

    expect(buildGatewayPageQuery()).toBe('')
    expect(buildGatewayPageQuery({ limit: 50, before: 180 })).toBe('?limit=50&before=180')
    expect(buildGatewayPageQuery({ limit: 0, before: 0 })).toBe('?limit=1')
    expect(buildGatewayPageQuery({ limit: 500, before: -10 })).toBe('?limit=200')
  })

  it('correlates resources by id when created_at precision differs between POST and GET readback', async () => {
    const postCreatedAt = '2026-12-04T04:05:06.123456789Z'
    const pgReadbackCreatedAt = '2026-12-04T04:05:06.123457Z'
    let createdCount = 0

    const createdVol: Resource = {
      id: 'vol-pg-1',
      project_id: 'proj-a',
      kind: 'volumes',
      name: 'pg-data',
      spec: { disk_gib: 30 },
      status: 'pending',
      operation: 'create',
      created_at: postCreatedAt,
    }
    const readyVol: Resource = {
      ...createdVol,
      status: 'ready',
      operation: undefined,
      created_at: pgReadbackCreatedAt,
    }

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method || 'GET').toUpperCase()
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(memberUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/projects/proj-a/servers') return jsonResponse([])
      if (url === '/v1/projects/proj-a/volumes' && method === 'POST') {
        createdCount++
        return jsonResponse(createdVol, 202)
      }
      if (url === '/v1/projects/proj-a/volumes') {
        return jsonResponse(createdCount > 0 ? [readyVol] : [])
      }
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)

    const microExpiresAt = new Date(Date.now() + 3600_000)
      .toISOString()
      .replace('Z', '456Z')

    const user = userEvent.setup()
    renderWithSession(['/projects/proj-a/volumes'], memberUser, microExpiresAt)

    await waitFor(() => {
      expect(screen.getByText('该项目下暂无数据卷')).toBeInTheDocument()
    })

    await user.click(screen.getAllByRole('button', { name: /创建数据卷/ })[0])
    await user.type(screen.getByLabelText('卷名称'), 'pg-data')
    const submitButtons = screen.getAllByRole('button', { name: /^创建数据卷$/ })
    await user.click(submitButtons[submitButtons.length - 1])

    await waitFor(() => {
      expect(screen.getByText('pg-data')).toBeInTheDocument()
      expect(screen.getByText('vol-pg-1')).toBeInTheDocument()
      expect(screen.getByText('就绪 (ready)')).toBeInTheDocument()
    })
  })

  it('paginates gateway events and webhook deliveries in descending ID order with gaps using limit=50 and before cursor', async () => {
    const page1Events: GatewayEvent[] = Array.from({ length: 50 }, (_, idx) => ({
      // Simulate gapped IDs descending from 280 down to 180
      id: 280 - idx * 2 - (idx === 49 ? 2 : 0),
      observed_at: '2026-12-04T01:56:10.123456789Z',
      type: 'failover',
      severity: 'warning',
      reason: 'interface_down',
      physnet: 'public',
      network_id: 'net-1',
      from_chassis: 'gw-a',
      to_chassis: 'gw-b',
    }))
    // Last item in page1 has id === 180
    page1Events[49].id = 180

    const page2Events: GatewayEvent[] = [
      {
        id: 142,
        observed_at: '2026-12-04T01:40:00.000000123Z',
        type: 'gateway_recovered',
        severity: 'info',
        reason: 'probe_ok',
        physnet: 'public',
        chassis: 'gw-a',
      },
    ]

    const page1Deliveries: WebhookDelivery[] = Array.from({ length: 50 }, (_, idx) => ({
      event_id: 280 - idx * 2,
      event_type: 'failover',
      endpoint_id: 'ep-1',
      destination_origin: 'https://alerts.example.com',
      state: 'delivered',
      created_at: '2026-12-04T01:56:10.654321Z',
      attempts: [],
    }))
    // Last item in page1Deliveries has event_id === 182

    const page2Deliveries: WebhookDelivery[] = [
      {
        event_id: 142,
        event_type: 'gateway_recovered',
        endpoint_id: 'ep-1',
        destination_origin: 'https://alerts.example.com',
        state: 'delivered',
        created_at: '2026-12-04T01:40:00.123456Z',
        attempts: [],
      },
    ]

    const requestedUrls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      requestedUrls.push(url)
      if (url === '/healthz') return jsonResponse({ status: 'up' })
      if (url === '/v1/me') return jsonResponse(adminUser)
      if (url === '/v1/projects') return jsonResponse([projectA])
      if (url === '/v1/gateways') {
        return jsonResponse({
          ownership_monitor: 'connected',
          gateways: [],
          networks: [],
        } satisfies GatewayDashboard)
      }
      if (url === '/v1/gateways/alerts') return jsonResponse([])
      if (url === '/v1/gateways/webhook') {
        return jsonResponse({ id: 'ep-1', url: 'https://alerts.example.com/hook' })
      }
      if (url === '/v1/gateways/events?limit=50') return jsonResponse(page1Events)
      if (url === '/v1/gateways/events?limit=50&before=180') return jsonResponse(page2Events)
      if (url === '/v1/gateways/webhook/deliveries?limit=50') return jsonResponse(page1Deliveries)
      if (url === '/v1/gateways/webhook/deliveries?limit=50&before=182') {
        return jsonResponse(page2Deliveries)
      }
      return jsonResponse([])
    })
    vi.stubGlobal('fetch', fetchMock)

    const user = userEvent.setup()
    renderWithSession(['/admin/gateways'], adminUser)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /加载更早事件 \(before=#180\)/ })).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: /加载更早投递记录 \(before=#182\)/ }),
      ).toBeInTheDocument()
    })

    // Nanosecond precision UTC timestamp preserved on event cell title
    expect(screen.getAllByTitle('2026-12-04T01:56:10.123456789Z').length).toBeGreaterThan(0)

    await user.click(screen.getByRole('button', { name: /加载更早事件 \(before=#180\)/ }))
    await user.click(screen.getByRole('button', { name: /加载更早投递记录 \(before=#182\)/ }))

    await waitFor(() => {
      expect(screen.getAllByText('#142').length).toBe(2)
      expect(
        screen.queryByRole('button', { name: /加载更早事件/ }),
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: /加载更早投递记录/ }),
      ).not.toBeInTheDocument()
    })

    expect(requestedUrls).toContain('/v1/gateways/events?limit=50&before=180')
    expect(requestedUrls).toContain('/v1/gateways/webhook/deliveries?limit=50&before=182')
  })
})
