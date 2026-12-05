import { useCallback, useEffect, useRef, useState } from 'react'
import { isAbortError } from '../api/client'

export interface ScopedQueryResult<T> {
  data: T | null
  loading: boolean
  error: unknown
  reload: () => Promise<void>
  setData: React.Dispatch<React.SetStateAction<T | null>>
}

/**
 * Runs a scoped async query keyed by `scopeKey` (e.g. `${token}:${projectId}`).
 * Immediately resets state on scope change, aborts previous in-flight requests,
 * and discards any late responses from an old scope.
 */
export function useScopedQuery<T>(
  scopeKey: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: { enabled?: boolean; resetOnScopeChange?: boolean } = {},
): ScopedQueryResult<T> {
  const { enabled = true, resetOnScopeChange = true } = options
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState<boolean>(enabled)
  const [error, setError] = useState<unknown>(null)

  const activeScopeRef = useRef<string>(scopeKey)
  activeScopeRef.current = scopeKey
  const requestSeqRef = useRef<number>(0)
  const controllerRef = useRef<AbortController | null>(null)
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  const run = useCallback(async () => {
    if (!enabled) {
      setLoading(false)
      return
    }
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    const reqScope = scopeKey
    const seq = ++requestSeqRef.current
    setLoading(true)
    setError(null)
    try {
      const result = await fetcherRef.current(controller.signal)
      if (
        controller.signal.aborted ||
        activeScopeRef.current !== reqScope ||
        requestSeqRef.current !== seq
      ) {
        return
      }
      setData(result)
    } catch (err) {
      if (
        isAbortError(err) ||
        controller.signal.aborted ||
        activeScopeRef.current !== reqScope ||
        requestSeqRef.current !== seq
      ) {
        return
      }
      setError(err)
    } finally {
      if (
        !controller.signal.aborted &&
        activeScopeRef.current === reqScope &&
        requestSeqRef.current === seq
      ) {
        setLoading(false)
      }
    }
  }, [enabled, scopeKey])

  useEffect(() => {
    if (resetOnScopeChange) {
      setData(null)
      setError(null)
    }
    void run()
    return () => {
      controllerRef.current?.abort()
    }
  }, [run, resetOnScopeChange])

  return { data, loading, error, reload: run, setData }
}
