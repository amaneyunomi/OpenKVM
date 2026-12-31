import { Link } from 'react-router-dom'
import {
  Box,
  Button,
  Card,
  CardActions,
  CardContent,
  Divider,
  Grid,
  Stack,
  Typography,
} from '@mui/material'
import AddIcon from '@mui/icons-material/Add'
import ArrowForwardIcon from '@mui/icons-material/ArrowForward'
import FolderOutlinedIcon from '@mui/icons-material/FolderOutlined'
import PeopleOutlineIcon from '@mui/icons-material/PeopleOutlined'
import RefreshIcon from '@mui/icons-material/Refresh'
import { useAuth } from '../contexts/AuthContext'
import { EmptyState, LoadingState } from '../components/EmptyState'
import { PageHeader } from '../components/PageHeader'
import { formatMiB } from '../utils/format'

export function ProjectsPage() {
  const { user, projects, projectsLoading, refreshProjects } = useAuth()

  return (
    <Box>
      <PageHeader
        title="项目列表"
        subtitle="选择要管理的 OpenKVM 项目。所有虚拟机、镜像、网络、卷、安全组和浮动 IP 均按项目隔离。"
        actions={
          <>
            <Button
              variant="outlined"
              color="secondary"
              startIcon={<RefreshIcon className={projectsLoading ? 'spin' : ''} />}
              onClick={() => void refreshProjects().catch(() => undefined)}
              disabled={projectsLoading}
            >
              刷新项目
            </Button>
            {user?.admin && (
              <Button
                component={Link}
                to="/admin/projects"
                variant="contained"
                startIcon={<AddIcon />}
              >
                管理 / 新建项目
              </Button>
            )}
          </>
        }
      />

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
              <Button component={Link} to="/admin/projects" variant="contained">
                前往项目管理
              </Button>
            ) : undefined
          }
        />
      ) : (
        <Grid container spacing={2.5}>
          {projects.map((proj) => {
            const memberCount = Object.keys(proj.members || {}).length
            return (
              <Grid key={proj.id} size={{ xs: 12, md: 6, lg: 4 }}>
                <Card sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
                  <CardContent sx={{ flex: 1 }}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: "center", mb: 0.5 }}>
                      <FolderOutlinedIcon fontSize="small" color="primary" />
                      <Typography variant="h3" component="h3">
                        {proj.name}
                      </Typography>
                    </Stack>
                    <Box sx={{ mb: 1.75 }}>
                      <code className="mono-id">{proj.id}</code>
                    </Box>
                    <Stack divider={<Divider />} spacing={1}>
                      <Stack direction="row" sx={{ justifyContent: "space-between", alignItems: "center" }}>
                        <Typography variant="body2" color="text.secondary">
                          成员数
                        </Typography>
                        <Stack direction="row" spacing={0.5} sx={{ alignItems: "center" }}>
                          <PeopleOutlineIcon sx={{ fontSize: 15, color: 'text.secondary' }} />
                          <Typography variant="body2">{memberCount}</Typography>
                        </Stack>
                      </Stack>
                      <Stack direction="row" sx={{ justifyContent: "space-between" }}>
                        <Typography variant="body2" color="text.secondary">
                          实例 / vCPU 上限
                        </Typography>
                        <Typography variant="body2">
                          {proj.quota.servers} 台 / {proj.quota.vcpus} vCPU
                        </Typography>
                      </Stack>
                      <Stack direction="row" sx={{ justifyContent: "space-between" }}>
                        <Typography variant="body2" color="text.secondary">
                          内存 / 磁盘上限
                        </Typography>
                        <Typography variant="body2">
                          {formatMiB(proj.quota.memory_mib)} / {proj.quota.disk_gib} GiB
                        </Typography>
                      </Stack>
                      <Stack direction="row" sx={{ justifyContent: "space-between" }}>
                        <Typography variant="body2" color="text.secondary">
                          网络 / 浮动 IP 上限
                        </Typography>
                        <Typography variant="body2">
                          {proj.quota.networks} 网络 / {proj.quota.floating_ips} EIP
                        </Typography>
                      </Stack>
                    </Stack>
                  </CardContent>
                  <Divider />
                  <CardActions sx={{ px: 2, py: 1.25, gap: 1 }}>
                    <Button
                      component={Link}
                      to={`/projects/${encodeURIComponent(proj.id)}/servers`}
                      variant="contained"
                      size="small"
                      endIcon={<ArrowForwardIcon fontSize="small" />}
                    >
                      进入虚拟机控制台
                    </Button>
                    <Button
                      component={Link}
                      to={`/projects/${encodeURIComponent(proj.id)}/overview`}
                      variant="outlined"
                      color="secondary"
                      size="small"
                    >
                      配额与概览
                    </Button>
                  </CardActions>
                </Card>
              </Grid>
            )
          })}
        </Grid>
      )}
    </Box>
  )
}
