import { useEffect, useState } from 'react'
import { matchApi } from '../services/api'

const NONE = { lines: new Map(), summaries: [] }
// The summary that the AI writes comes some seconds after the end of an innings.
const LOOK_AGAIN = [0, 8000, 25000, 45000]

/**
 * What the AI wrote about a match: `lines` (the number of a ball -> its commentary) and the
 * `summaries` of the innings that have ended. `address` is "demo" or a match ID. With "demo", the
 * summaries of the match before stay until the new match has its own. The page works without both,
 * so a failure is not shown: the simulator's own texts stay.
 */
export function useMatchAi(address, match, subscribeExtras) {
  const [state, setState] = useState(NONE)
  const id = match?._id
  // Changes when an innings begins or the match ends.
  const stage = `${match?.innings.length}-${match?.status}`

  useEffect(() => {
    setState((old) => ({ ...old, lines: new Map() }))
    if (!id) return
    let isCurrent = true
    const add = (found) =>
      isCurrent &&
      setState((old) => ({
        ...old,
        lines: new Map([...old.lines, ...found.map(({ sequence, text }) => [sequence, text])]),
      }))
    const load = () =>
      matchApi.getLines(id).then(({ data }) => add(Array.isArray(data?.lines) ? data.lines : []), () => {})
    load()
    const unsubscribe = subscribeExtras((message) => {
      if (!message) load() // after a reconnect
      else if (message.type === 'commentary' && message.matchId === id) add(message.lines)
    })
    return () => {
      isCurrent = false
      unsubscribe()
    }
  }, [id, subscribeExtras])

  useEffect(() => {
    setState((old) => ({ ...old, summaries: [] }))
  }, [address])

  useEffect(() => {
    if (!id) return
    let isCurrent = true
    const load = async () => {
      try {
        const { data } = await matchApi.getSummaries(address)
        if (isCurrent && Array.isArray(data?.summaries)) {
          setState((old) => ({ ...old, summaries: data.summaries }))
        }
      } catch {
        // The next look may succeed.
      }
    }
    const timers = LOOK_AGAIN.map((time) => setTimeout(load, time))
    return () => {
      isCurrent = false
      timers.forEach(clearTimeout)
    }
  }, [address, id, stage])

  return state
}
