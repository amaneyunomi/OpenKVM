import { Box, Chip, CircularProgress, Stack } from '@mui/material'
import {
  migrationStageLabel,
  operationLabel,
  powerStateLabel,
  statusLabel,
} from '../utils/format'

export function ResourceStatusBadge({
  status,
  operation,
}: {
  status: string
  operation?: string
}) {
  const color: 'success' | 'warning' | 'info' | 'error' | 'default' =
    status === 'ready'
      ? 'success'
      : status === 'pending' || status === 'uploading'
        ? 'warning'
        : status === 'awaiting_upload'
          ? 'info'
          : status === 'error'
            ? 'error'
            : 'default'

  const showSpinner = status === 'pending' || status === 'uploading'

  return (
    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", flexWrap: "wrap" }} useFlexGap>
      <Chip
        size="small"
        color={color}
        variant="outlined"
        icon={showSpinner ? <CircularProgress size={12} color="inherit" /> : undefined}
        label={statusLabel(status)}
        sx={{ height: 24, fontSize: '0.75rem' }}
      />
      {operation && status !== 'ready' && (
        <Chip
          size="small"
          variant="outlined"
          label={operationLabel(operation)}
          title="当前或最近操作"
          sx={{ height: 24, fontSize: '0.75rem', color: 'text.secondary' }}
        />
      )}
    </Stack>
  )
}

export function PowerStateBadge({
  powerState,
  confirming,
  loading,
  error,
}: {
  powerState?: string | null
  confirming?: string | null
  loading?: boolean
  error?: string | null
}) {
  if (loading && !powerState) {
    return (
      <Chip
        size="small"
        variant="outlined"
        icon={<CircularProgress size={12} color="inherit" />}
        label="读取运行态…"
        sx={{ height: 24, fontSize: '0.75rem' }}
      />
    )
  }

  const color: 'success' | 'warning' | 'error' | 'default' =
    powerState === 'running'
      ? 'success'
      : powerState === 'paused' || powerState === 'pmsuspended' || powerState === 'in shutdown'
        ? 'warning'
        : powerState === 'crashed'
          ? 'error'
          : 'default'

  return (
    <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", flexWrap: "wrap" }} useFlexGap>
      <Chip
        size="small"
        color={color}
        variant="outlined"
        icon={
          <Box
            component="span"
            sx={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              ml: 1,
              bgcolor:
                powerState === 'running'
                  ? 'success.main'
                  : powerState === 'crashed'
                    ? 'error.main'
                    : powerState === 'paused' || powerState === 'pmsuspended' || powerState === 'in shutdown'
                      ? 'warning.main'
                      : 'text.disabled',
            }}
          />
        }
        label={powerState ? powerStateLabel(powerState) : '未观测'}
        sx={{ height: 24, fontSize: '0.75rem' }}
      />
      {confirming && (
        <Chip
          size="small"
          color="info"
          variant="outlined"
          icon={<CircularProgress size={12} color="inherit" />}
          label={confirming}
          sx={{ height: 24, fontSize: '0.75rem' }}
        />
      )}
      {error && !confirming && (
        <Chip
          size="small"
          color="error"
          variant="outlined"
          label="运行态读取异常"
          title={error}
          sx={{ height: 24, fontSize: '0.75rem' }}
        />
      )}
    </Stack>
  )
}

export function MigrationStageBadge({ stage }: { stage: string }) {
  const color: 'success' | 'error' | 'warning' =
    stage === 'succeeded'
      ? 'success'
      : stage === 'rolled_back'
        ? 'error'
        : 'warning'
  const spinning = stage === 'queued' || stage === 'transferring' || stage === 'committing'
  return (
    <Chip
      size="small"
      color={color}
      variant="outlined"
      icon={spinning ? <CircularProgress size={12} color="inherit" /> : undefined}
      label={migrationStageLabel(stage)}
      sx={{ height: 24, fontSize: '0.75rem' }}
    />
  )
}

export function DeliveryStateBadge({ state }: { state: string }) {
  const color: 'success' | 'error' | 'warning' =
    state === 'delivered'
      ? 'success'
      : state === 'failed' || state === 'cancelled'
        ? 'error'
        : 'warning'
  return (
    <Chip
      size="small"
      color={color}
      variant="outlined"
      label={state}
      sx={{ height: 24, fontSize: '0.75rem' }}
    />
  )
}
