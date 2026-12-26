import { useEffect, useState } from 'react'
import { matchApi, getErrorMessage } from '../services/api'

// `latest` is the newest leaderboard that the server sent by itself, or null.
export default function Leaderboard({ matchId, latest }) {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  useEffect(() => {
    let cancelled = false

    async function load() {
      setLoading(true)
      setError(null)
      try {
        const { data } = await matchApi.getLeaderboard(matchId)
        if (cancelled) return
        const list = Array.isArray(data) ? data : data?.leaderboard || []
        setRows(list)
      } catch (err) {
        if (!cancelled) setError(getErrorMessage(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    load()
    const interval = setInterval(load, 30000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [matchId])

  useEffect(() => {
    if (!latest) return
    setRows(latest)
    setError(null)
    setLoading(false)
  }, [latest])

  return (
    <section className="card card-pad" aria-label="Prediction leaderboard">
      <h2 className="card-title mb-3">Leaderboard</h2>

      {loading && rows.length === 0 ? (
        <div className="space-y-2" aria-busy="true">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="h-9 animate-pulse rounded-md bg-night-800" />
          ))}
        </div>
      ) : error && rows.length === 0 ? (
        <p role="alert" className="text-sm text-error-light">{error}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-night-400">No scored predictions yet. Predict the next over to be the first.</p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wider text-night-400">
              <th scope="col" className="pb-2 pr-2 font-medium">Rank</th>
              <th scope="col" className="pb-2 pr-2 font-medium">Player</th>
              <th scope="col" className="pb-2 pr-2 text-right font-medium">Pts</th>
              <th scope="col" className="pb-2 text-right font-medium">Correct</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-night-800/70">
            {rows.map((row, index) => (
              <tr key={row.userId || index} className="text-night-200">
                <td className="py-2 pr-2 font-mono font-bold text-pitch-400">{row.rank ?? index + 1}</td>
                <td className="py-2 pr-2 font-medium text-white">{row.name || row.username || '—'}</td>
                <td className="py-2 pr-2 text-right font-mono">{row.points ?? 0}</td>
                <td className="py-2 text-right font-mono">{row.correctPredictions ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
