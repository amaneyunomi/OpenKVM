import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { api } from '../api/endpoints'
import { isAbortError, setUnauthorizedHandler } from '../api/client'
import type { Project, User } from '../api/types'
import { parseTimestampMs } from '../utils/format'

const STORAGE_KEY = 'openkvm.session.v1'

interface StoredSession {
  token: string
  expiresAt: string
}

interface AuthContextValue {
  token: string | null
  expiresAt: string | null
  user: User | null
  projects: Project[]
  initializing: boolean
  projectsLoading: boolean
  sessionNotice: string | null
  clearSessionNotice: () => void
  login: (name: string, password: string) => Promise<{ user: User; projects: Project[] }>
  logout: () => Promise<void>
  refreshProjects: (signal?: AbortSignal) => Promise<Project[]>
  invalidateSession: (notice?: string) => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

function readStoredSession(): StoredSession | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredSession>
    if (!parsed.token || !parsed.expiresAt) return null
    const expiresMs = parseTimestampMs(parsed.expiresAt)
    if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
      sessionStorage.removeItem(STORAGE_KEY)
      return null
    }
    return { token: parsed.token, expiresAt: parsed.expiresAt }
  } catch {
    return null
  }
}

function writeStoredSession(session: StoredSession | null) {
  try {
    if (!session) {
      sessionStorage.removeItem(STORAGE_KEY)
      sessionStorage.removeItem('openkvm.activeProject.v1')
    } else {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session))
    }
  } catch {
    // ignore storage errors
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const initial = useMemo(() => readStoredSession(), [])
  const [token, setToken] = useState<string | null>(initial?.token ?? null)
  const [expiresAt, setExpiresAt] = useState<string | null>(initial?.expiresAt ?? null)
  const [user, setUser] = useState<User | null>(null)
  const [projects, setProjects] = useState<Project[]>([])
  const [initializing, setInitializing] = useState<boolean>(Boolean(initial?.token))
  const [projectsLoading, setProjectsLoading] = useState<boolean>(false)
  const [sessionNotice, setSessionNotice] = useState<string | null>(null)

  const activeTokenRef = useRef<string | null>(token)
  activeTokenRef.current = token
  const scopeControllerRef = useRef<AbortController | null>(null)
  const skipEffectTokenRef = useRef<string | null>(null)

  const clearSessionState = useCallback((notice?: string) => {
    scopeControllerRef.current?.abort()
    scopeControllerRef.current = null
    activeTokenRef.current = null
    skipEffectTokenRef.current = null
    writeStoredSession(null)
    setToken(null)
    setExpiresAt(null)
    setUser(null)
    setProjects([])
    setInitializing(false)
    setProjectsLoading(false)
    if (notice) {
      setSessionNotice(notice)
    }
  }, [])

  const invalidateSession = useCallback(
    (notice = '会话已失效或已过期，请重新登录。') => {
      clearSessionState(notice)
    },
    [clearSessionState],
  )

  useEffect(() => {
    setUnauthorizedHandler((requestToken) => {
      if (activeTokenRef.current !== requestToken) return
      invalidateSession('登录状态已过期或被服务端撤销 (401)，请重新登录。')
    })
    return () => setUnauthorizedHandler(null)
  }, [invalidateSession])

  // Validate existing session via GET /v1/me and load GET /v1/projects
  useEffect(() => {
    if (!token) {
      setInitializing(false)
      return
    }
    if (skipEffectTokenRef.current === token) {
      skipEffectTokenRef.current = null
      setInitializing(false)
      return
    }
    const controller = new AbortController()
    scopeControllerRef.current?.abort()
    scopeControllerRef.current = controller
    const reqToken = token

    let active = true
    ;(async () => {
      try {
        setProjectsLoading(true)
        const me = await api.me(reqToken, controller.signal)
        if (!active || activeTokenRef.current !== reqToken) return
        setUser(me)
        const list = await api.listProjects(reqToken, controller.signal)
        if (!active || activeTokenRef.current !== reqToken) return
        setProjects(list)
      } catch (err) {
        if (!active || activeTokenRef.current !== reqToken || isAbortError(err)) return
        clearSessionState('现有会话校验失败，请重新登录。')
      } finally {
        if (active && activeTokenRef.current === reqToken) {
          setInitializing(false)
          setProjectsLoading(false)
        }
      }
    })()

    return () => {
      active = false
      controller.abort()
    }
  }, [token, clearSessionState])

  // Auto-expire timer based on expires_at (12h lifetime)
  useEffect(() => {
    if (!expiresAt || !token) return
    const ms = parseTimestampMs(expiresAt) - Date.now()
    if (!Number.isFinite(ms)) return
    if (ms <= 0) {
      invalidateSession('会话令牌已到达 12 小时有效期，请重新登录。')
      return
    }
    const timer = window.setTimeout(() => {
      invalidateSession('会话令牌已到达 12 小时有效期，请重新登录。')
    }, Math.min(ms, 2_147_483_647))
    return () => window.clearTimeout(timer)
  }, [expiresAt, token, invalidateSession])

  const login = useCallback(async (name: string, password: string) => {
    setSessionNotice(null)
    const res = await api.login(name, password)
    writeStoredSession({ token: res.token, expiresAt: res.expires_at })
    activeTokenRef.current = res.token
    skipEffectTokenRef.current = res.token
    setToken(res.token)
    setExpiresAt(res.expires_at)
    setUser(res.user)
    setProjectsLoading(true)
    try {
      const list = await api.listProjects(res.token)
      if (activeTokenRef.current === res.token) {
        setProjects(list)
      }
      return { user: res.user, projects: list }
    } finally {
      if (activeTokenRef.current === res.token) {
        setProjectsLoading(false)
      }
    }
  }, [])

  const logout = useCallback(async () => {
    const currentToken = activeTokenRef.current
    clearSessionState()
    if (currentToken) {
      try {
        await api.logout(currentToken)
      } catch {
        // Session already cleared locally regardless of server response
      }
    }
  }, [clearSessionState])

  const refreshProjects = useCallback(async (signal?: AbortSignal) => {
    const reqToken = activeTokenRef.current
    if (!reqToken) return []
    setProjectsLoading(true)
    try {
      const list = await api.listProjects(reqToken, signal)
      if (activeTokenRef.current === reqToken) {
        setProjects(list)
      }
      return list
    } finally {
      if (activeTokenRef.current === reqToken) {
        setProjectsLoading(false)
      }
    }
  }, [])

  const clearSessionNotice = useCallback(() => setSessionNotice(null), [])

  const value = useMemo<AuthContextValue>(
    () => ({
      token,
      expiresAt,
      user,
      projects,
      initializing,
      projectsLoading,
      sessionNotice,
      clearSessionNotice,
      login,
      logout,
      refreshProjects,
      invalidateSession,
    }),
    [
      token,
      expiresAt,
      user,
      projects,
      initializing,
      projectsLoading,
      sessionNotice,
      clearSessionNotice,
      login,
      logout,
      refreshProjects,
      invalidateSession,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
