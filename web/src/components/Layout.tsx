import { useEffect, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router-dom'
import {
  AppBar,
  Box,
  Button,
  Chip,
  Divider,
  Drawer,
  IconButton,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  ListSubheader,
  MenuItem,
  Stack,
  TextField,
  Toolbar,
  Tooltip,
  Typography,
} from '@mui/material'
import AlbumOutlinedIcon from '@mui/icons-material/AlbumOutlined'
import AssessmentOutlinedIcon from '@mui/icons-material/AssessmentOutlined'
import DnsOutlinedIcon from '@mui/icons-material/DnsOutlined'
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined'
import HubOutlinedIcon from '@mui/icons-material/HubOutlined'
import LogoutIcon from '@mui/icons-material/Logout'
import MemoryOutlinedIcon from '@mui/icons-material/MemoryOutlined'
import MenuIcon from '@mui/icons-material/Menu'
import PeopleOutlineIcon from '@mui/icons-material/PeopleOutlined'
import PublicOutlinedIcon from '@mui/icons-material/PublicOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import RouterOutlinedIcon from '@mui/icons-material/RouterOutlined'
import SecurityOutlinedIcon from '@mui/icons-material/SecurityOutlined'
import StorageOutlinedIcon from '@mui/icons-material/StorageOutlined'
import VpnKeyOutlinedIcon from '@mui/icons-material/VpnKeyOutlined'
import { api } from '../api/endpoints'
import { isAbortError } from '../api/client'
import { useAuth } from '../contexts/AuthContext'

const DRAWER_WIDTH = 252
export const ACTIVE_PROJECT_STORAGE_KEY = 'openkvm.activeProject.v1'

const navItemSx = {
  borderRadius: 1.5,
  mx: 1,
  mb: 0.15,
  py: 0.5,
  color: '#cbd5e1',
  '& .MuiListItemIcon-root': {
    color: '#94a3b8',
    minWidth: 34,
  },
  '&:hover': {
    bgcolor: 'rgba(255, 255, 255, 0.08)',
    color: '#ffffff',
    '& .MuiListItemIcon-root': { color: '#ffffff' },
  },
  '&.active': {
    bgcolor: 'primary.main',
    color: '#ffffff',
    '& .MuiListItemIcon-root': { color: '#ffffff' },
    '&:hover': {
      bgcolor: 'primary.dark',
    },
  },
}

const subheaderSx = {
  bgcolor: 'transparent',
  color: '#64748b',
  fontSize: '0.72rem',
  fontWeight: 600,
  letterSpacing: '0.04em',
  textTransform: 'uppercase',
  lineHeight: '26px',
  px: 2,
}

export function Layout() {
  const { user, projects, projectsLoading, logout, refreshProjects } = useAuth()
  const { projectId } = useParams<{ projectId?: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const [health, setHealth] = useState<'checking' | 'up' | 'down'>('checking')
  const [mobileOpen, setMobileOpen] = useState(false)
  const [rememberedProjectId, setRememberedProjectId] = useState<string>(() => {
    try {
      return sessionStorage.getItem(ACTIVE_PROJECT_STORAGE_KEY) || ''
    } catch {
      return ''
    }
  })

  useEffect(() => {
    if (!projectId) return
    setRememberedProjectId(projectId)
    try {
      sessionStorage.setItem(ACTIVE_PROJECT_STORAGE_KEY, projectId)
    } catch {
      // Ignore storage errors (e.g. restricted browsing mode)
    }
  }, [projectId])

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

  const validRememberedId =
    rememberedProjectId && projects.some((p) => p.id === rememberedProjectId)
      ? rememberedProjectId
      : undefined
  const activeProjectId = projectId || validRememberedId || projects[0]?.id
  const sidebarProject = projects.find((p) => p.id === activeProjectId) ?? null

  const drawerContent = (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        bgcolor: '#0f172a',
        color: '#e2e8f0',
      }}
    >
      <Box sx={{ px: 2, py: 1.5, borderBottom: '1px solid #1e293b' }}>
        <Box
          component={Link}
          to="/"
          onClick={() => setMobileOpen(false)}
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1.5,
            textDecoration: 'none',
            color: 'inherit',
          }}
        >
          <Box
            sx={{
              width: 36,
              height: 36,
              borderRadius: 2,
              bgcolor: 'primary.main',
              color: '#fff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontWeight: 700,
              fontSize: '0.78rem',
              letterSpacing: '0.03em',
            }}
          >
            KVM
          </Box>
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 700, lineHeight: 1.2 }} color="#fff">
              OpenKVM
            </Typography>
            <Typography variant="caption" sx={{ color: '#94a3b8' }}>
              控制端管理台
            </Typography>
          </Box>
        </Box>
      </Box>

      <Box
        component="nav"
        aria-label="主导航"
        sx={{
          flex: 1,
          overflowY: 'auto',
          py: 0.75,
          scrollbarWidth: 'thin',
          scrollbarColor: '#334155 transparent',
        }}
      >
        {activeProjectId ? (
          <List
            dense
            subheader={
              <ListSubheader component="div" sx={subheaderSx}>
                项目资源{sidebarProject ? ` · ${sidebarProject.name}` : ''}
              </ListSubheader>
            }
          >
            <ListItemButton
              component={NavLink}
              to={`/projects/${activeProjectId}/servers`}
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <DnsOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="虚拟机" />
            </ListItemButton>
            <ListItemButton
              component={NavLink}
              to={`/projects/${activeProjectId}/overview`}
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <AssessmentOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="概览与配额" />
            </ListItemButton>
            <ListItemButton
              component={NavLink}
              to={`/projects/${activeProjectId}/images`}
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <AlbumOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="镜像" />
            </ListItemButton>
            <ListItemButton
              component={NavLink}
              to={`/projects/${activeProjectId}/networks`}
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <HubOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="网络" />
            </ListItemButton>
            <ListItemButton
              component={NavLink}
              to={`/projects/${activeProjectId}/volumes`}
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <StorageOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="数据卷" />
            </ListItemButton>
            <ListItemButton
              component={NavLink}
              to={`/projects/${activeProjectId}/security-groups`}
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <SecurityOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="安全组" />
            </ListItemButton>
            <ListItemButton
              component={NavLink}
              to={`/projects/${activeProjectId}/floating-ips`}
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <PublicOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="浮动 IP" />
            </ListItemButton>
          </List>
        ) : (
          <List
            dense
            subheader={
              <ListSubheader component="div" sx={subheaderSx}>
                项目工作区
              </ListSubheader>
            }
          >
            <ListItemButton
              component={NavLink}
              to="/projects"
              onClick={() => setMobileOpen(false)}
              sx={navItemSx}
            >
              <ListItemIcon>
                <FolderOutlinedIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="项目选择" />
            </ListItemButton>
          </List>
        )}

        {user?.admin && (
          <>
            <Divider sx={{ borderColor: '#1e293b', my: 0.75 }} />
            <List
              dense
              subheader={
                <ListSubheader component="div" sx={subheaderSx}>
                  平台运维 (管理员)
                </ListSubheader>
              }
            >
              <ListItemButton
                component={NavLink}
                to="/admin/nodes"
                onClick={() => setMobileOpen(false)}
                sx={navItemSx}
              >
                <ListItemIcon>
                  <MemoryOutlinedIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText primary="计算节点" />
              </ListItemButton>
              <ListItemButton
                component={NavLink}
                to="/admin/gateways"
                onClick={() => setMobileOpen(false)}
                sx={navItemSx}
              >
                <ListItemIcon>
                  <RouterOutlinedIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText primary="网关与告警" />
              </ListItemButton>
              <ListItemButton
                component={NavLink}
                to="/admin/projects"
                onClick={() => setMobileOpen(false)}
                sx={navItemSx}
              >
                <ListItemIcon>
                  <FolderOutlinedIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText primary="项目管理" />
              </ListItemButton>
              <ListItemButton
                component={NavLink}
                to="/admin/users"
                onClick={() => setMobileOpen(false)}
                sx={navItemSx}
              >
                <ListItemIcon>
                  <PeopleOutlineIcon fontSize="small" />
                </ListItemIcon>
                <ListItemText primary="用户管理" />
              </ListItemButton>
            </List>
          </>
        )}

        <Divider sx={{ borderColor: '#1e293b', my: 0.75 }} />
        <List
          dense
          subheader={
            <ListSubheader component="div" sx={subheaderSx}>
              个人
            </ListSubheader>
          }
        >
          <ListItemButton
            component={NavLink}
            to="/projects"
            end
            onClick={() => setMobileOpen(false)}
            sx={navItemSx}
          >
            <ListItemIcon>
              <FolderOutlinedIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText primary="所有可见项目" />
          </ListItemButton>
          <ListItemButton
            component={NavLink}
            to="/account"
            onClick={() => setMobileOpen(false)}
            sx={navItemSx}
          >
            <ListItemIcon>
              <VpnKeyOutlinedIcon fontSize="small" />
            </ListItemIcon>
            <ListItemText primary="账号与密码" />
          </ListItemButton>
        </List>
      </Box>

      <Box sx={{ p: 1.5, borderTop: '1px solid #1e293b' }}>
        <Chip
          size="small"
          variant="outlined"
          title="控制端 GET /healthz 状态"
          icon={
            <Box
              component="span"
              sx={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                ml: 1,
                bgcolor:
                  health === 'up'
                    ? '#10b981'
                    : health === 'down'
                      ? '#ef4444'
                      : '#94a3b8',
              }}
            />
          }
          label={`API: ${health === 'up' ? '在线' : health === 'down' ? '离线' : '探测中'}`}
          sx={{
            width: '100%',
            justifyContent: 'flex-start',
            color: '#cbd5e1',
            borderColor: '#334155',
            bgcolor: 'rgba(30, 41, 59, 0.7)',
          }}
        />
      </Box>
    </Box>
  )

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: 'background.default' }}>
      <Box component="aside" sx={{ width: { md: DRAWER_WIDTH }, flexShrink: { md: 0 } }}>
        <Drawer
          variant="temporary"
          open={mobileOpen}
          onClose={() => setMobileOpen(false)}
          sx={{
            display: { xs: 'block', md: 'none' },
            '& .MuiDrawer-paper': { width: DRAWER_WIDTH, boxSizing: 'border-box', border: 0 },
          }}
        >
          {drawerContent}
        </Drawer>
        <Drawer
          variant="permanent"
          open
          sx={{
            display: { xs: 'none', md: 'block' },
            '& .MuiDrawer-paper': { width: DRAWER_WIDTH, boxSizing: 'border-box', border: 0 },
          }}
        >
          {drawerContent}
        </Drawer>
      </Box>

      <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <AppBar
          position="sticky"
          color="inherit"
          elevation={0}
          sx={{
            bgcolor: 'background.paper',
            borderBottom: '1px solid',
            borderColor: 'divider',
          }}
        >
          <Toolbar sx={{ gap: 1.5, minHeight: 58, px: { xs: 1.5, sm: 3 } }}>
            <IconButton
              edge="start"
              aria-label="打开导航菜单"
              onClick={() => setMobileOpen(true)}
              sx={{ display: { md: 'none' } }}
            >
              <MenuIcon />
            </IconButton>

            <Stack direction="row" spacing={1} sx={{ alignItems: "center", flex: 1, minWidth: 0 }}>
              <FolderOutlinedIcon fontSize="small" color="action" />
              <TextField
                id="project-switcher"
                select
                size="small"
                fullWidth={false}
                value={projectId || ''}
                onChange={(e) => handleProjectChange(e.target.value)}
                disabled={projectsLoading || projects.length === 0}
                slotProps={{
                  select: {
                    displayEmpty: true,
                    inputProps: { 'aria-label': '切换项目' },
                  },
                }}
                sx={{
                  bgcolor: 'background.default',
                  borderRadius: 1.5,
                  minWidth: { xs: 140, sm: 230 },
                  maxWidth: 320,
                  '& .MuiSelect-select': {
                    py: 0.75,
                    fontSize: '0.85rem',
                  },
                }}
              >
                {!projectId && (
                  <MenuItem value="">
                    {projects.length === 0 ? '暂无可访问项目' : '选择项目…'}
                  </MenuItem>
                )}
                {projects.map((proj) => (
                  <MenuItem key={proj.id} value={proj.id}>
                    {proj.name} ({proj.id.slice(0, 8)})
                  </MenuItem>
                ))}
              </TextField>
              <Tooltip title="刷新项目列表">
                <span>
                  <IconButton
                    size="small"
                    aria-label="刷新项目列表"
                    onClick={() => void refreshProjects().catch(() => undefined)}
                  >
                    <RefreshIcon fontSize="small" className={projectsLoading ? 'spin' : ''} />
                  </IconButton>
                </span>
              </Tooltip>
            </Stack>

            <Stack direction="row" sx={{ alignItems: "center" }} spacing={1.25}>
              {user && (
                <Stack direction="row" sx={{ alignItems: "center" }} spacing={0.75}>
                  <Typography
                    variant="body2"
                    sx={{ fontWeight: 600, display: { xs: 'none', sm: 'inline' } }}
                  >
                    {user.name}
                  </Typography>
                  <Chip
                    size="small"
                    color={user.admin ? 'warning' : 'primary'}
                    variant="outlined"
                    label={user.admin ? '管理员' : '项目成员'}
                    sx={{ height: 22, fontSize: '0.72rem' }}
                  />
                </Stack>
              )}
              <Button
                size="small"
                variant="outlined"
                color="secondary"
                startIcon={<LogoutIcon fontSize="small" />}
                onClick={() => void handleLogout()}
              >
                退出登录
              </Button>
            </Stack>
          </Toolbar>
        </AppBar>

        <Box component="main" sx={{ flex: 1, p: { xs: 2, sm: 3 }, maxWidth: 1440, width: '100%', mx: 'auto' }}>
          <Outlet />
        </Box>
      </Box>
    </Box>
  )
}
