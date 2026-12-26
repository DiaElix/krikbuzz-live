import { useCallback, useEffect, useRef, useState } from 'react'
import { WS_URL, WS_RECONNECT_BASE_DELAY, WS_RECONNECT_MAX_DELAY, DEMO_MATCH_ID } from '../config'
import { matchApi, getErrorMessage } from '../services/api'
import { openConnection } from '../services/liveConnection'
import { LOADING, openMatch } from '../services/liveMatch'

const DELAYS = { baseDelay: WS_RECONNECT_BASE_DELAY, maxDelay: WS_RECONNECT_MAX_DELAY }

const connect = (handlers) =>
  openConnection({
    url: `${WS_URL}/ws`,
    createSocket: (url) => new WebSocket(url),
    ...DELAYS,
    ...handlers,
  })

// Shows the sample match. The file is loaded only here, so it is not in a production build.
function openSample(setState) {
  let isClosed = false
  let stop = () => {}
  import('../services/sampleData').then(({ SAMPLE_MATCH, SAMPLE_BALLS, makeSampleBallEmitter }) => {
    if (isClosed) return
    setState({ ...LOADING, phase: 'ready', match: SAMPLE_MATCH, balls: SAMPLE_BALLS })
    stop = makeSampleBallEmitter((ball) => {
      setState((prev) => ({ ...prev, balls: [...prev.balls, ball] }))
    })
  })
  return () => {
    isClosed = true
    stop()
  }
}

/**
 * The match with this ID, or the demo match, loaded from the REST API. Only the demo match
 * is then kept up to date over the WebSocket. `live` in the result says how that goes.
 *
 * Sample data is shown only if `sample` asks for it, and only in development. It never
 * replaces a failed request, and uses no connection.
 */
export function useMatchSocket(matchId = DEMO_MATCH_ID, { sample = false } = {}) {
  const [state, setState] = useState(LOADING)
  const sessionRef = useRef(null)
  const extraListenersRef = useRef(new Set())
  const isSampleMode = import.meta.env.DEV && sample

  useEffect(() => {
    setState(LOADING)
    if (import.meta.env.DEV && isSampleMode) return openSample(setState)

    const session = openMatch({
      api: matchApi,
      id: matchId,
      onChange: setState,
      onExtra: (message) => extraListenersRef.current.forEach((listener) => listener(message)),
      describeError: getErrorMessage,
      connect,
      ...DELAYS,
    })
    sessionRef.current = session
    return () => {
      sessionRef.current = null
      session.close()
    }
  }, [matchId, isSampleMode])

  const retry = useCallback(() => sessionRef.current?.retry(), [])

  // Chat messages and AI commentary are passed on one by one. As state, two at the same moment could become one.
  const subscribeExtras = useCallback((listener) => {
    const listeners = extraListenersRef.current
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, [])

  return { ...state, isSampleMode, retry, subscribeExtras }
}
