import { useState } from 'react'
import { matchApi, getErrorMessage, getFieldErrors } from '../services/api'

const EXAMPLE_QUESTIONS = [
  'Who is the top scorer?',
  'What is the current run rate?',
  'How many wickets have fallen?',
  'What happened in the last over?',
]

export default function AskMatch({ matchId }) {
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState(null)
  const [asked, setAsked] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)

  async function ask(q) {
    const trimmed = (q ?? question).trim()
    if (!trimmed || loading) return
    setLoading(true)
    setError(null)
    setAsked(trimmed)
    try {
      const { data } = await matchApi.ask(matchId, trimmed)
      setAnswer(data?.answer || data?.response || 'No answer returned.')
    } catch (err) {
      setError(getFieldErrors(err).question ?? getErrorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  return (
    <section className="card card-pad" aria-label="Ask the match AI">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="card-title">Ask the Match</h2>
        <span className="rounded-full bg-pitch-500/10 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-pitch-400">
          AI
        </span>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          ask()
        }}
        className="flex gap-2"
      >
        <label htmlFor="ask-input" className="sr-only">Ask a question about the match</label>
        <input
          id="ask-input"
          className="input min-w-0 flex-1"
          autoComplete="off"
          maxLength={200}
          placeholder="e.g. What is the current run rate?"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button type="submit" className="btn-primary" disabled={!question.trim() || loading}>
          {loading ? 'Thinking…' : 'Ask'}
        </button>
      </form>

      <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Suggested questions">
        {EXAMPLE_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => ask(q)}
            disabled={loading}
            className="rounded-full border border-night-700 px-2.5 py-1 text-xs text-night-300 transition-colors duration-150 hover:border-pitch-500 hover:text-pitch-300 disabled:opacity-50"
          >
            {q}
          </button>
        ))}
      </div>

      <div className="mt-4 min-h-[72px] rounded-lg border border-night-800 bg-night-850 p-3.5">
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-night-400" role="status" aria-busy="true">
            <span className="h-2 w-2 animate-pulse-dot rounded-full bg-pitch-400" aria-hidden="true" />
            Analysing the match…
          </div>
        ) : error ? (
          <p role="alert" className="text-sm text-error-light">{error}</p>
        ) : answer ? (
          <div className="animate-fade-up" role="status">
            <p className="text-xs font-medium text-night-400">Q: {asked}</p>
            <p className="mt-1.5 text-sm leading-relaxed text-night-100">{answer}</p>
          </div>
        ) : (
          <p className="text-sm text-night-400">
            Ask anything about the live match — run rate, wickets, partnerships and more.
          </p>
        )}
      </div>
    </section>
  )
}
