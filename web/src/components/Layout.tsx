import { useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  Activity,
  Cpu,
  Disc,
  FolderKanban,
  Globe,
  HardDrive,
  KeyRound,
  LogOut,
  Network,
  Radio,
  RefreshCw,
  Server,
  Shield,
  Users,
} from 'lucide-react'
import { api } from '../api/endpoints'
import { isAbortError } from '../api/client'
import { useAuth } from '../contexts/AuthContext'

export function Layout() {
  const { user, projects, projectsLoading, logout, refreshProjects } = useAuth()
  const { projectId } = useParams<{ projectId?: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const [health, setHealth] = useState<'checking' | 'up' | 'down'>('checking')

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    const check = async () => {
      try {
        const res = await api.healthz(controller.signal)
        if (active) setHealth(res.status === 'up' ? 'up' : 'down')
      } catch (err) {
        if (active && !isAbortError(err)) setHealth('down')
      }
    }
    void check()
    const timer = window.setInterval(check, 30_000)
    return () => {
      active = false
      controller.abort()
      window.clearInterval(timer)
    }
  }, [])

  const currentProject = projects.find((p) => p.id === projectId) ?? null

  const handleProjectChange = (nextProjectId: string) => {
    if (!nextProjectId || nextProjectId === projectId) return
    const sectionMatch = location.pathname.match(/^\/projects\/[^/]+\/([^/]+)/)
    const section = sectionMatch ? sectionMatch[1] : 'servers'
    navigate(`/projects/${encodeURIComponent(nextProjectId)}/${section}`)
  }

  const handleLogout = async () => {
    await logout()
    navigate('/login', { replace: true })
  }

  const activeProjectId = projectId || projects[0]?.id

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <Link to="/" className="brand-link">
            <span className="brand-mark">KVM</span>
            <span className="brand-text">
              <strong>OpenKVM</strong>
              <small>控制端管理台</small>
            </span>
          </Link>
        </div>

        <nav className="sidebar-nav" aria-label="主导航">
          {activeProjectId ? (
            <div className="nav-section">
              <div className="nav-section-title">
                项目资源{currentProject ? ` · ${currentProject.name}` : ''}
              </div>
              <NavLink to={`/projects/${activeProjectId}/servers`} className="nav-item">
                <Server size={16} />
                <span>虚拟机</span>
              </NavLink>
              <NavLink to={`/projects/${activeProjectId}/overview`} className="nav-item">
                <Activity size={16} />
                <span>概览与配额</span>
              </NavLink>
              <NavLink to={`/projects/${activeProjectId}/images`} className="nav-item">
                <Disc size={16} />
                <span>镜像</span>
              </NavLink>
              <NavLink to={`/projects/${activeProjectId}/networks`} className="nav-item">
                <Network size={16} />
                <span>网络</span>
              </NavLink>
              <NavLink to={`/projects/${activeProjectId}/volumes`} className="nav-item">
                <HardDrive size={16} />
                <span>数据卷</span>
              </NavLink>
              <NavLink to={`/projects/${activeProjectId}/security-groups`} className="nav-item">
                <Shield size={16} />
                <span>安全组</span>
              </NavLink>
              <NavLink to={`/projects/${activeProjectId}/floating-ips`} className="nav-item">
                <Globe size={16} />
                <span>浮动 IP</span>
              </NavLink>
            </div>
          ) : (
            <div className="nav-section">
              <div className="nav-section-title">项目工作区</div>
              <NavLink to="/projects" className="nav-item">
                <FolderKanban size={16} />
                <span>项目选择</span>
              </NavLink>
            </div>
          )}

          {user?.admin && (
            <div className="nav-section">
              <div className="nav-section-title">平台运维 (管理员)</div>
              <NavLink to="/admin/nodes" className="nav-item">
                <Cpu size={16} />
                <span>计算节点</span>
              </NavLink>
              <NavLink to="/admin/gateways" className="nav-item">
                <Radio size={16} />
                <span>网关与告警</span>
              </NavLink>
              <NavLink to="/admin/projects" className="nav-item">
                <FolderKanban size={16} />
                <span>项目管理</span>
              </NavLink>
              <NavLink to="/admin/users" className="nav-item">
                <Users size={16} />
                <span>用户管理</span>
              </NavLink>
            </div>
          )}

          <div className="nav-section">
            <div className="nav-section-title">个人</div>
            <NavLink to="/projects" end className="nav-item">
              <FolderKanban size={16} />
              <span>所有可见项目</span>
            </NavLink>
            <NavLink to="/account" className="nav-item">
              <KeyRound size={16} />
              <span>账号与密码</span>
            </NavLink>
          </div>
        </nav>

        <div className="sidebar-footer">
          <div className="health-pill" title="控制端 GET /healthz 状态">
            <span
              className={`dot ${
                health === 'up' ? 'dot-live' : health === 'down' ? 'dot-danger' : ''
              }`}
            />
            <span>
              API: {health === 'up' ? '在线' : health === 'down' ? '离线' : '探测中'}
            </span>
          </div>
        </div>
      </aside>

      <div className="main-column">
        <header className="topbar">
          <div className="topbar-left">
            <label htmlFor="project-switcher" className="sr-only">
              切换项目
            </label>
            <div className="project-switcher-wrap">
              <FolderKanban size={16} className="text-muted" />
              <select
                id="project-switcher"
                aria-label="切换项目"
                className="project-select"
                value={projectId || ''}
                onChange={(e) => handleProjectChange(e.target.value)}
                disabled={projectsLoading || projects.length === 0}
              >
                {!projectId && (
                  <option value="">
                    {projects.length === 0 ? '暂无可访问项目' : '选择项目…'}
                  </option>
                )}
                {projects.map((proj) => (
                  <option key={proj.id} value={proj.id}>
                    {proj.name} ({proj.id.slice(0, 8)})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="icon-btn"
                title="刷新项目列表"
                aria-label="刷新项目列表"
                onClick={() => void refreshProjects().catch(() => undefined)}
              >
                <RefreshCw size={14} className={projectsLoading ? 'spin' : ''} />
              </button>
            </div>
          </div>

          <div className="topbar-right">
            {user && (
              <div className="user-pill">
                <span className="user-name">{user.name}</span>
                <span className={`role-tag ${user.admin ? 'role-admin' : 'role-member'}`}>
                  {user.admin ? '管理员' : '项目成员'}
                </span>
              </div>
            )}
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => void handleLogout()}
            >
              <LogOut size={14} />
              <span>退出登录</span>
            </button>
          </div>
        </header>

        <main className="workspace">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
