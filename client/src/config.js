// Where the server is. The two settings are read while the page is built. Without them, a built page
// uses the address that it came from, which is right if the server itself sends it.
const withoutSlash = (url) => url.replace(/\/+$/, '')
const LOCAL = import.meta.env.DEV ? 'http://localhost:5000' : ''
export const API_URL = withoutSlash(import.meta.env.VITE_API_URL || LOCAL)
// "http" becomes "ws", and "https" becomes "wss".
export const WS_URL = withoutSlash(
  import.meta.env.VITE_WS_URL || API_URL || window.location.origin
).replace(/^http/, 'ws')
export const DEMO_MATCH_ID = 'demo'

export const PREDICTION_BUCKETS = [
  { id: '0-5', label: '0–5 runs', hint: 'Tight overs, dot-ball pressure' },
  { id: '6-10', label: '6–10 runs', hint: 'Rotating strike, occasional boundary' },
  { id: '11+', label: '11+ runs', hint: 'Power hitting, boundaries expected' },
]

export const WS_RECONNECT_BASE_DELAY = 2000
export const WS_RECONNECT_MAX_DELAY = 15000
