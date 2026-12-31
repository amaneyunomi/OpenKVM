import { useCallback, useEffect, useRef, useState } from 'react'
import { isAbortError } from '../api/client'

export interface ScopedQueryResult<T> {
  data: T | null
  loading: boolean
  error: unknown
  reload: () => Promise<void>
  setData: React.Dispatch<React.SetStateAction<T | null>>
}

interface ScopedState<T> {
  scope: string
  value: T
}

/**
 * Runs a scoped async query keyed by `scopeKey` (e.g. `${token}:${projectId}`).
 * Synchronously hides stale data from previous scopes on the very first render
 * of a new scopeKey, aborts in-flight requests, and discards late responses.
 */
export function useScopedQuery<T>(
  scopeKey: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: { enabled?: boolean; resetOnScopeChange?: boolean } = {},
): ScopedQueryResult<T> {
  const { enabled = true, resetOnScopeChange = true } = options
  const [dataState, setDataState] = useState<ScopedState<T | null>>({
    scope: scopeKey,
    value: null,
  })
  const [errorState, setErrorState] = useState<ScopedState<unknown>>({
    scope: scopeKey,
    value: null,
  })
  const [loading, setLoading] = useState<boolean>(enabled)

  const activeScopeRef = useRef<string>(scopeKey)
  activeScopeRef.current = scopeKey
  const requestSeqRef = useRef<number>(0)
  const controllerRef = useRef<AbortController | null>(null)
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  const setData: React.Dispatch<React.SetStateAction<T | null>> = useCallback(
    (action) => {
      const targetScope = activeScopeRef.current
      setDataState((prev) => {
        const base = resetOnScopeChange && prev.scope !== targetScope ? null : prev.value
        const next =
          typeof action === 'function'
            ? (action as (p: T | null) => T | null)(base)
            : action
        return { scope: targetScope, value: next }
      })
    },
    [resetOnScopeChange],
  )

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
    setErrorState({ scope: reqScope, value: null })
    try {
      const result = await fetcherRef.current(controller.signal)
      if (
        controller.signal.aborted ||
        activeScopeRef.current !== reqScope ||
        requestSeqRef.current !== seq
      ) {
        return
      }
      setDataState({ scope: reqScope, value: result })
    } catch (err) {
      if (
        isAbortError(err) ||
        controller.signal.aborted ||
        activeScopeRef.current !== reqScope ||
        requestSeqRef.current !== seq
      ) {
        return
      }
      setErrorState({ scope: reqScope, value: err })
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
      setDataState({ scope: scopeKey, value: null })
      setErrorState({ scope: scopeKey, value: null })
    }
    void run()
    return () => {
      controllerRef.current?.abort()
    }
  }, [run, resetOnScopeChange, scopeKey])

  const scopeMismatch = resetOnScopeChange && dataState.scope !== scopeKey
  const errorMismatch = resetOnScopeChange && errorState.scope !== scopeKey

  return {
    data: scopeMismatch ? null : dataState.value,
    loading: scopeMismatch ? Boolean(enabled) : loading,
    error: errorMismatch ? null : errorState.value,
    reload: run,
    setData,
  }
}
