import { BrowserRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { ToastProvider } from './contexts/ToastContext'
import { Layout } from './components/Layout'
import { LoadingState } from './components/EmptyState'
import { LoginPage } from './pages/LoginPage'
import { ProjectsPage } from './pages/ProjectsPage'
import { ServersPage } from './pages/ServersPage'
import { ServerDetailPage } from './pages/ServerDetailPage'
import { ProjectOverviewPage } from './pages/ProjectOverviewPage'
import { ImagesPage } from './pages/ImagesPage'
import { NetworksPage } from './pages/NetworksPage'
import { VolumesPage } from './pages/VolumesPage'
import { SecurityGroupsPage } from './pages/SecurityGroupsPage'
import { FloatingIPsPage } from './pages/FloatingIPsPage'
import { AdminNodesPage } from './pages/AdminNodesPage'
import { AdminGatewaysPage } from './pages/AdminGatewaysPage'
import { AdminUsersPage } from './pages/AdminUsersPage'
import { AdminProjectsPage } from './pages/AdminProjectsPage'
import { AccountPage } from './pages/AccountPage'

function RequireAuth() {
  const { token, initializing } = useAuth()
  if (initializing) {
    return (
      <div className="fullscreen-loading">
        <LoadingState message="正在验证会话状态 (/v1/me)…" />
      </div>
    )
  }
  if (!token) {
    return <Navigate to="/login" replace />
  }
  return <Outlet />
}

function IndexRedirect() {
  const { projects, projectsLoading } = useAuth()
  if (projectsLoading && projects.length === 0) {
    return <LoadingState message="正在加载可访问项目…" />
  }
  if (projects.length > 0) {
    return (
      <Navigate
        to={`/projects/${encodeURIComponent(projects[0].id)}/servers`}
        replace
      />
    )
  }
  return <Navigate to="/projects" replace />
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<Layout />}>
          <Route index element={<IndexRedirect />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:projectId/servers" element={<ServersPage />} />
          <Route
            path="/projects/:projectId/servers/:serverId"
            element={<ServerDetailPage />}
          />
          <Route
            path="/projects/:projectId/overview"
            element={<ProjectOverviewPage />}
          />
          <Route path="/projects/:projectId/images" element={<ImagesPage />} />
          <Route path="/projects/:projectId/networks" element={<NetworksPage />} />
          <Route path="/projects/:projectId/volumes" element={<VolumesPage />} />
          <Route
            path="/projects/:projectId/security-groups"
            element={<SecurityGroupsPage />}
          />
          <Route
            path="/projects/:projectId/floating-ips"
            element={<FloatingIPsPage />}
          />
          <Route path="/admin/nodes" element={<AdminNodesPage />} />
          <Route path="/admin/gateways" element={<AdminGatewaysPage />} />
          <Route path="/admin/users" element={<AdminUsersPage />} />
          <Route path="/admin/projects" element={<AdminProjectsPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Route>
    </Routes>
  )
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <ToastProvider>
          <AppRoutes />
        </ToastProvider>
      </AuthProvider>
    </BrowserRouter>
  )
}
