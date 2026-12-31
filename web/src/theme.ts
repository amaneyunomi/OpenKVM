import { createTheme } from '@mui/material/styles'

export const MONO_FONT =
  "'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace"

export const theme = createTheme({
  palette: {
    mode: 'light',
    primary: {
      main: '#1976d2',
      dark: '#1565c0',
      light: '#42a5f5',
    },
    secondary: {
      main: '#475569',
    },
    success: {
      main: '#059669',
    },
    warning: {
      main: '#d97706',
    },
    error: {
      main: '#dc2626',
    },
    info: {
      main: '#0284c7',
    },
    background: {
      default: '#f4f6f9',
      paper: '#ffffff',
    },
    text: {
      primary: '#0f172a',
      secondary: '#475569',
    },
    divider: '#e2e8f0',
  },
  shape: {
    borderRadius: 10,
  },
  typography: {
    fontFamily:
      "'Roboto', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', sans-serif",
    fontSize: 14,
    h1: {
      fontSize: '1.5rem',
      fontWeight: 600,
      lineHeight: 1.3,
    },
    h2: {
      fontSize: '1.125rem',
      fontWeight: 600,
      lineHeight: 1.35,
    },
    h3: {
      fontSize: '1rem',
      fontWeight: 600,
      lineHeight: 1.4,
    },
    h4: {
      fontSize: '0.95rem',
      fontWeight: 600,
      lineHeight: 1.4,
    },
    button: {
      textTransform: 'none',
      fontWeight: 500,
    },
  },
  components: {
    MuiButton: {
      defaultProps: {
        disableElevation: true,
      },
      styleOverrides: {
        root: {
          borderRadius: 8,
          whiteSpace: 'nowrap',
        },
        sizeSmall: {
          minWidth: 'auto',
          padding: '3px 8px',
          fontSize: '0.79rem',
          '& .MuiButton-startIcon': {
            marginRight: 4,
          },
        },
      },
    },
    MuiPaper: {
      styleOverrides: {
        outlined: {
          borderColor: '#e2e8f0',
        },
      },
    },
    MuiCard: {
      defaultProps: {
        variant: 'outlined',
      },
      styleOverrides: {
        root: {
          borderColor: '#e2e8f0',
        },
      },
    },
    MuiTableContainer: {
      styleOverrides: {
        root: {
          overflowX: 'auto',
        },
      },
    },
    MuiTableCell: {
      styleOverrides: {
        head: {
          fontWeight: 600,
          fontSize: '0.78rem',
          color: '#475569',
          backgroundColor: '#f8fafc',
          whiteSpace: 'nowrap',
        },
        body: {
          fontSize: '0.84rem',
          verticalAlign: 'middle',
        },
        sizeSmall: {
          padding: '7px 10px',
        },
      },
    },
    MuiChip: {
      styleOverrides: {
        root: {
          fontWeight: 500,
        },
      },
    },
    MuiNativeSelect: {
      styleOverrides: {
        select: {
          appearance: 'none',
          WebkitAppearance: 'none',
          MozAppearance: 'none',
        },
        icon: {
          position: 'absolute',
          right: 7,
          top: 'calc(50% - 0.5em)',
          pointerEvents: 'none',
        },
      },
    },
    MuiFormGroup: {
      styleOverrides: {
        root: {
          gap: 8,
          paddingLeft: 4,
        },
      },
    },
    MuiFormControlLabel: {
      styleOverrides: {
        root: {
          marginLeft: 0,
          marginRight: 12,
        },
      },
    },
    MuiTextField: {
      defaultProps: {
        size: 'small',
        fullWidth: true,
        slotProps: {
          inputLabel: {
            required: false,
          },
        },
      },
    },
    MuiDialog: {
      defaultProps: {
        transitionDuration: 120,
      },
      styleOverrides: {
        paper: {
          borderRadius: 12,
          backgroundColor: '#ffffff',
          backgroundImage: 'none',
        },
      },
    },
    MuiPopover: {
      defaultProps: {
        transitionDuration: 100,
      },
      styleOverrides: {
        paper: {
          backgroundColor: '#ffffff',
          backgroundImage: 'none',
          border: '1px solid #e2e8f0',
        },
      },
    },
    MuiMenu: {
      defaultProps: {
        transitionDuration: 100,
      },
      styleOverrides: {
        paper: {
          borderRadius: 10,
          backgroundColor: '#ffffff',
          backgroundImage: 'none',
        },
      },
    },
    MuiBackdrop: {
      styleOverrides: {
        root: {
          '&:not(.MuiBackdrop-invisible)': {
            backgroundColor: 'rgba(15, 23, 42, 0.55)',
          },
        },
        invisible: {
          backgroundColor: 'transparent',
        },
      },
    },
    MuiAlert: {
      styleOverrides: {
        root: {
          borderRadius: 8,
        },
      },
    },
  },
})
