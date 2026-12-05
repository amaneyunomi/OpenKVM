import { Link } from 'react-router-dom'
import { ArrowRight, FolderKanban, Plus, RefreshCw, Users } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { EmptyState, LoadingState } from '../components/EmptyState'
import { formatMiB } from '../utils/format'

export function ProjectsPage() {
  const { user, projects, projectsLoading, refreshProjects } = useAuth()

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>项目列表</h1>
          <p className="text-muted">
            选择要管理的 OpenKVM 项目。所有虚拟机、镜像、网络、卷、安全组和浮动 IP 均按项目隔离。
          </p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void refreshProjects().catch(() => undefined)}
            disabled={projectsLoading}
          >
            <RefreshCw size={15} className={projectsLoading ? 'spin' : ''} />
            <span>刷新项目</span>
          </button>
          {user?.admin && (
            <Link to="/admin/projects" className="btn btn-primary">
              <Plus size={15} />
              <span>管理 / 新建项目</span>
            </Link>
          )}
        </div>
      </div>

      {projectsLoading && projects.length === 0 ? (
        <LoadingState message="正在读取可访问项目…" />
      ) : projects.length === 0 ? (
        <EmptyState
          title="暂无可访问的项目"
          description={
            user?.admin
              ? '当前控制端还没有项目，请前往项目管理创建项目。'
              : '当前账号尚未被分配到任何项目，请联系管理员授予项目成员资格。'
          }
          action={
            user?.admin ? (
              <Link to="/admin/projects" className="btn btn-primary">
                前往项目管理
              </Link>
            ) : undefined
          }
        />
      ) : (
        <div className="card-grid">
          {projects.map((proj) => {
            const memberCount = Object.keys(proj.members || {}).length
            return (
              <div key={proj.id} className="card project-card">
                <div className="card-header">
                  <div className="card-title-row">
                    <FolderKanban size={18} className="text-accent" />
                    <h3>{proj.name}</h3>
                  </div>
                  <code className="mono-id">{proj.id}</code>
                </div>
                <div className="kv-list">
                  <div className="kv-item">
                    <span className="text-muted">成员数</span>
                    <span>
                      <Users size={13} /> {memberCount}
                    </span>
                  </div>
                  <div className="kv-item">
                    <span className="text-muted">实例 / vCPU 上限</span>
                    <span>
                      {proj.quota.servers} 台 / {proj.quota.vcpus} vCPU
                    </span>
                  </div>
                  <div className="kv-item">
                    <span className="text-muted">内存 / 磁盘上限</span>
                    <span>
                      {formatMiB(proj.quota.memory_mib)} / {proj.quota.disk_gib} GiB
                    </span>
                  </div>
                  <div className="kv-item">
                    <span className="text-muted">网络 / 浮动 IP 上限</span>
                    <span>
                      {proj.quota.networks} 网络 / {proj.quota.floating_ips} EIP
                    </span>
                  </div>
                </div>
                <div className="card-footer-actions">
                  <Link
                    to={`/projects/${encodeURIComponent(proj.id)}/servers`}
                    className="btn btn-primary btn-sm"
                  >
                    <span>进入虚拟机控制台</span>
                    <ArrowRight size={14} />
                  </Link>
                  <Link
                    to={`/projects/${encodeURIComponent(proj.id)}/overview`}
                    className="btn btn-secondary btn-sm"
                  >
                    <span>配额与概览</span>
                  </Link>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
