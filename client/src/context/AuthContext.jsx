import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  authApi,
  clearSession,
  getErrorMessage,
  getFieldErrors,
  getStoredToken,
  removeCachedUser,
  setSessionEndedHandler,
  storeToken,
} from '../services/api'

const AuthContext = createContext(null)

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true) // restoring session at mount
  const sessionCheckRef = useRef(null)

  // Before the session check, so that its 401 is noticed too.
  useEffect(() => {
    setSessionEndedHandler(() => setUser(null))
    return () => setSessionEndedHandler(null)
  }, [])

  // Only the backend decides whether a stored token still counts. Until it answers, nobody
  // is logged in. A 401 clears the token (see api.js). After any other failure the token
  // stays, and the next page load tries again.
  useEffect(() => {
    removeCachedUser()
    const token = getStoredToken()
    if (!token) {
      setLoading(false)
      return
    }

    let isCurrent = true
    // StrictMode runs this effect twice in development. Both runs share one request.
    sessionCheckRef.current ??= authApi.me()
    sessionCheckRef.current
      .then(({ data }) => {
        // Someone may have logged in or out meanwhile. Then this answer is too old.
        if (isCurrent && getStoredToken() === token) setUser(data?.user ?? null)
      })
      .catch(() => {})
      .finally(() => {
        if (isCurrent) setLoading(false)
      })
    return () => {
      isCurrent = false
    }
  }, [])

  const login = useCallback(async ({ email, password }) => {
    try {
      const { data } = await authApi.login({ email, password })
      storeToken(data.token)
      setUser(data.user)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: getErrorMessage(error), fieldErrors: getFieldErrors(error) }
    }
  }, [])

  const signup = useCallback(async ({ email, password, name }) => {
    try {
      const { data } = await authApi.signup({ email, password, name })
      storeToken(data.token)
      setUser(data.user)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: getErrorMessage(error), fieldErrors: getFieldErrors(error) }
    }
  }, [])

  const logout = useCallback(() => {
    clearSession()
    setUser(null)
  }, [])

  const value = useMemo(
    () => ({
      user,
      isAuthenticated: Boolean(user),
      isAdmin: user?.role === 'admin',
      loading,
      login,
      signup,
      logout,
    }),
    [user, loading, login, signup, logout]
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider')
  return ctx
}
