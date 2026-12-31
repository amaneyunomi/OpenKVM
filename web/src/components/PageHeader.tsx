import React from 'react'
import { Box, Stack, Typography } from '@mui/material'

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: React.ReactNode
  subtitle?: React.ReactNode
  actions?: React.ReactNode
}) {
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={2}
      sx={{ justifyContent: "space-between", alignItems: { xs: 'flex-start', sm: 'flex-start' }, mb: 2.5 }}
    >
      <Box>
        <Typography variant="h1" component="h1" sx={{ mb: subtitle ? 0.5 : 0 }}>
          {title}
        </Typography>
        {subtitle && (
          <Typography variant="body2" color="text.secondary">
            {subtitle}
          </Typography>
        )}
      </Box>
      {actions && (
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }} useFlexGap>
          {actions}
        </Stack>
      )}
    </Stack>
  )
}
