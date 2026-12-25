import { useEffect, useState } from 'react'
import { matchApi, getErrorMessage } from '../services/api'
import { PREDICTION_BUCKETS } from '../config'
import { useAuth } from '../context/AuthContext'

export default function PredictionPanel({ matchId, innings, over, isSampleMode }) {
  const { isAuthenticated } = useAuth()
  const [selected, setSelected] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [feedback, setFeedback] = useState(null) // { type: 'success' | 'error', text }

  // Lock predictions for overs that have already started or finished.
  const overStarted = over != null && innings != null && over <= Math.floor(innings.overs || 0)
  const locked = overStarted || isSampleMode

  useEffect(() => {
    setFeedback(null)
    setSelected(null)
  }, [over, innings?.number])

  async function handleSubmit(event) {
    event.preventDefault()
    if (!selected || submitting) return
    setSubmitting(true)
    setFeedback(null)
    try {
      await matchApi.submitPrediction(matchId, {
        innings: innings?.number,
        over,
        bucket: selected,
      })
      setFeedback({
        type: 'success',
        text: `Prediction locked in: ${selected} runs in over ${over + 1}.`,
      })
    } catch (error) {
      setFeedback({ type: 'error', text: getErrorMessage(error) })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <section className="card card-pad" aria-label="Over predictions">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="card-title">Predict next over</h2>
        {over != null && (
          <span className="rounded-md bg-night-800 px-2 py-1 font-mono text-xs text-pitch-400">
            Over {over + 1}
          </span>
        )}
      </div>

      {!isAuthenticated ? (
        <p className="text-sm text-night-300">
          <span className="font-medium text-pitch-400">Log in</span> to predict the next over and
          climb the leaderboard.
        </p>
      ) : locked ? (
        <p className="rounded-lg border border-ember-700/40 bg-ember-900/20 px-3 py-2.5 text-sm text-ember-200">
          {isSampleMode
            ? 'Predictions need the live backend connection.'
            : `Predictions for over ${over + 1} are locked — the over has begun.`}
        </p>
      ) : (
        <form onSubmit={handleSubmit}>
          <fieldset>
            <legend className="mb-2 text-sm text-night-300">
              How many runs will be scored in over {over + 1}?
            </legend>
            <div className="grid gap-2 sm:grid-cols-3">
              {PREDICTION_BUCKETS.map((bucket) => {
                const active = selected === bucket.id
                return (
                  <label
                    key={bucket.id}
                    className={`cursor-pointer rounded-lg border px-3 py-2.5 text-center transition-colors duration-150 ${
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

          {feedback && (
            <p
              role="status"
              className={`mt-3 rounded-lg px-3 py-2 text-sm ${
                feedback.type === 'success'
                  ? 'bg-pitch-900/40 text-pitch-200'
                  : 'bg-error/15 text-error-light'
              }`}
            >
              {feedback.text}
            </p>
          )}

          <button
            type="submit"
            className="btn-primary mt-4 w-full"
            disabled={!selected || submitting}
          >
            {submitting ? 'Submitting…' : 'Submit prediction'}
          </button>
        </form>
      )}
    </section>
  )
}
