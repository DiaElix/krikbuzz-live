import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { matchApi, getErrorMessage } from '../services/api'
import { PREDICTION_BUCKETS } from '../config'
import { useAuth } from '../context/AuthContext'

const labelOf = (id) => PREDICTION_BUCKETS.find((bucket) => bucket.id === id)?.label ?? id

function resultText({ over, bucket, status, points, overRuns }) {
  const start = `Over ${over + 1}: you said ${labelOf(bucket)}`
  if (status === 'scored') return `${start}, it was ${overRuns}. ${points > 0 ? `+${points}` : 'No'} points`
  if (status === 'void') return `${start}, but it was never bowled.`
  return `${start}. Waiting for the result.`
}

// `nextOver` is { innings, over } or null. The server decides whether it is still open.
// `leaderboard` changes when an over was scored, and then the results are loaded again.
export default function PredictionPanel({ matchId, nextOver, leaderboard, isSampleMode }) {
  const { isAuthenticated } = useAuth()
  const [selected, setSelected] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(null)
  const [predictions, setPredictions] = useState([]) // the fan's own, newest first

  const { innings, over } = nextOver ?? {}
  const canLoad = isAuthenticated && !isSampleMode

  const load = useCallback(async () => {
    const { data } = await matchApi.getPredictions(matchId)
    return Array.isArray(data?.predictions) ? data.predictions : []
  }, [matchId])

  useEffect(() => {
    if (!canLoad) {
      setPredictions([])
      return
    }
    let isCurrent = true
    // Without this list a fan can still predict, so a failure is not shown.
    load().then((list) => isCurrent && setPredictions(list), () => {})
    return () => {
      isCurrent = false
    }
  }, [canLoad, load, leaderboard])

  useEffect(() => {
    setError(null)
    setSelected(null)
  }, [innings, over])

  // The newest one is enough: an older match can have had the same over.
  const [latest] = predictions
  const mine = latest?.status === 'open' && latest.innings === innings && latest.over === over ? latest : null
  const past = predictions.filter((prediction) => prediction !== mine).slice(0, 3)

  async function handleSubmit(event) {
    event.preventDefault()
    if (!selected || submitting || !nextOver) return
    setSubmitting(true)
    setError(null)
    try {
      const { data } = await matchApi.submitPrediction(matchId, { innings, over, bucket: selected })
      setPredictions((list) => [data.prediction, ...list])
    } catch (err) {
      setError(getErrorMessage(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="card card-pad" aria-label="Over predictions">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="card-title">Predict next over</h2>
        {nextOver && (
          <span className="rounded-md bg-night-800 px-2 py-1 font-mono text-xs text-pitch-400">
            Over {over + 1}
          </span>
        )}
      </div>

      {!isAuthenticated ? (
        <p className="text-sm text-night-300">
          <Link to="/login" className="font-medium text-pitch-400 underline">Log in</Link> to predict
          the next over and climb the leaderboard.
        </p>
      ) : isSampleMode ? (
        <p className="text-sm text-night-300">Predictions need the live backend connection.</p>
      ) : !nextOver ? (
        <p className="text-sm text-night-300">
          There is no over to predict right now. Predictions open again when the next match starts.
        </p>
      ) : mine ? (
        <p role="status" className="rounded-lg bg-pitch-900/40 px-3 py-2.5 text-sm text-pitch-200">
          Locked in: {labelOf(mine.bucket)} in over {over + 1}.
        </p>
      ) : (
        <form onSubmit={handleSubmit}>
          <fieldset>
            <legend className="mb-2 text-sm text-night-300">
              How many runs will be scored in over {over + 1}? It locks when that over starts.
            </legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {PREDICTION_BUCKETS.map((bucket) => {
                const active = selected === bucket.id
                return (
                  <label
                    key={bucket.id}
                    className={`cursor-pointer rounded-lg border px-3 py-2.5 text-center transition-colors duration-150 focus-within:ring-2 focus-within:ring-pitch-400 ${
                      active
                        ? 'border-pitch-500 bg-pitch-500/10 text-pitch-300'
                        : 'border-night-700 bg-night-850 text-night-200 hover:border-night-600'
                    }`}
                  >
                    <input
                      type="radio"
                      name="prediction-bucket"
                      value={bucket.id}
                      checked={active}
                      onChange={() => setSelected(bucket.id)}
                      className="sr-only"
                    />
                    <span className="block text-sm font-semibold">{bucket.label}</span>
                    <span className="mt-0.5 block text-[11px] leading-tight text-night-400">
                      {bucket.hint}
                    </span>
                  </label>
                )
              })}
            </div>
          </fieldset>

          {error && (
            <p role="alert" className="mt-3 rounded-lg bg-error/15 px-3 py-2 text-sm text-error-light">
              {error}
            </p>
          )}

          <button type="submit" className="btn-primary mt-4 w-full" disabled={!selected || submitting}>
            {submitting ? 'Submitting…' : 'Submit prediction'}
          </button>
        </form>
      )}

      {canLoad && past.length > 0 && (
        <ul className="mt-4 space-y-1.5 border-t border-night-800 pt-3 text-xs text-night-300" aria-label="Your latest predictions">
          {past.map((prediction) => (
            <li key={prediction._id}>{resultText(prediction)}</li>
          ))}
        </ul>
      )}
    </section>
  )
}
