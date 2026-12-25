export const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000'
export const WS_URL = import.meta.env.VITE_WS_URL || 'ws://localhost:5000'
export const DEMO_MATCH_ID = 'demo'

export const PREDICTION_BUCKETS = [
  { id: '0-5', label: '0–5 runs', hint: 'Tight overs, dot-ball pressure' },
  { id: '6-10', label: '6–10 runs', hint: 'Rotating strike, occasional boundary' },
  { id: '11+', label: '11+ runs', hint: 'Power hitting, boundaries expected' },
]

export const WS_RECONNECT_BASE_DELAY = 2000
export const WS_RECONNECT_MAX_DELAY = 15000
