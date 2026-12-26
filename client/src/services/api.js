import axios from 'axios'
import { API_URL } from '../config'

const TOKEN_KEY = 'krikbuzz_token'
const OLD_USER_KEY = 'krikbuzz_user' // no longer written, only removed

const LOGIN_PATH = '/api/auth/login'
const REGISTER_PATH = '/api/auth/signup'

export function getStoredToken() {
  return localStorage.getItem(TOKEN_KEY)
}

export function storeToken(token) {
  if (token) {
    localStorage.setItem(TOKEN_KEY, token)
  } else {
    localStorage.removeItem(TOKEN_KEY)
  }
}

export function removeCachedUser() {
  localStorage.removeItem(OLD_USER_KEY)
}

export function clearSession() {
  storeToken(null)
  removeCachedUser()
}

// AuthContext sets this, to learn when a 401 has ended the session.
let sessionEndedHandler = null

export function setSessionEndedHandler(handler) {
  sessionEndedHandler = handler
}

const api = axios.create({
  baseURL: API_URL,
  timeout: 15000,
})

// Logging in and registering need no token. Without one, a wrong password (also a 401)
// can never end a session.
api.interceptors.request.use((config) => {
  const token = getStoredToken()
  if (token && ![LOGIN_PATH, REGISTER_PATH].includes(config.url)) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

// Ends the session only if the refused token is still the stored one. So a late answer
// cannot remove a newer token, and of several 401s only the first does anything.
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const token = getStoredToken()
    const sent = error.config?.headers?.Authorization
    if (error.response?.status === 401 && token && sent === `Bearer ${token}`) {
      clearSession()
      sessionEndedHandler?.()
    }
    return Promise.reject(error)
  }
)

export function getErrorMessage(error) {
  if (error.code === 'ECONNABORTED') return 'The request timed out. Please try again.'
  if (error.response) {
    return (
      error.response.data?.message ||
      error.response.data?.error ||
      `Request failed (${error.response.status})`
    )
  }
  if (error.request) {
    return 'Cannot reach the server. Please check that the backend is running.'
  }
  return error.message || 'Something went wrong.'
}

// The backend's messages for single fields, such as { email: 'Already in use' }.
export function getFieldErrors(error) {
  return error.response?.data?.errors ?? {}
}

export const authApi = {
  signup: ({ email, password, name }) =>
    api.post(REGISTER_PATH, { email, password, name }),
  login: ({ email, password }) => api.post(LOGIN_PATH, { email, password }),
  me: () => api.get('/api/auth/me'),
}

export const matchApi = {
  getHealth: () => api.get('/api/health'),
  getMatches: () => api.get('/api/matches'),
  // "options" can hold a signal, which cancels the request.
  getMatch: (id, options) => api.get(`/api/matches/${encodeURIComponent(id)}`, options),
  // These need the match's real ID. The backend does not know "demo" here.
  getScore: (id, options) => api.get(`/api/matches/${id}/score`, options),
  getDeliveries: (id, { after, limit }, options) =>
    api.get(`/api/matches/${id}/deliveries`, { ...options, params: { after, limit } }),
  getCommentary: (id, { before, limit }, options) =>
    api.get(`/api/matches/${id}/commentary`, { ...options, params: { before, limit } }),
  getTeam: (id, options) => api.get(`/api/teams/${id}`, options),
  submitPrediction: (id, { innings, over, bucket }) =>
    api.post(`/api/matches/${id}/predictions`, { innings, over, bucket }),
  getPredictions: (id) => api.get(`/api/matches/${id}/predictions`),
  getLeaderboard: (id) => api.get(`/api/matches/${id}/leaderboard`),
  // Without `since`, these are the latest messages.
  getChat: (id, since) => api.get(`/api/matches/${id}/chat`, { params: { since } }),
  postChat: (id, text) => api.post(`/api/matches/${id}/chat`, { text }),
  // The AI commentary, and the summaries of the innings that have ended.
  getLines: (id) => api.get(`/api/matches/${id}/lines`),
  getSummaries: (id) => api.get(`/api/matches/${id}/summaries`),
  ask: (id, question) => api.post(`/api/matches/${id}/ask`, { question }),
}

export default api
