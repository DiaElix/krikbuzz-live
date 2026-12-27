import { useEffect, useRef, useState } from 'react'
import { matchApi, getErrorMessage, getFieldErrors } from '../services/api'
import { canListen, canSpeak, listen, speak } from '../services/voice'

const MAX_LENGTH = 200 // as on the server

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
  const [isListening, setIsListening] = useState(false)
  const [isReading, setIsReading] = useState(false)
  const listeningRef = useRef(null) // { stop, cancel } while the microphone is on
  const stopReadingRef = useRef(null)

  // Leaving the page turns off the microphone and the voice.
  useEffect(
    () => () => {
      listeningRef.current?.cancel()
      stopReadingRef.current?.()
    },
    []
  )

  function stopReading() {
    stopReadingRef.current?.()
    stopReadingRef.current = null
    setIsReading(false)
  }

  function toggleReading() {
    if (isReading) return stopReading()
    setIsReading(true)
    stopReadingRef.current = speak(answer, () => setIsReading(false))
  }

  // The first tap starts listening. A second tap stops, and asks what was heard so far.
  function toggleListening() {
    if (loading) return
    if (isListening) return listeningRef.current?.stop()
    stopReading() // or the microphone would hear the answer
    setError(null)
    setQuestion('')
    setIsListening(true)
    listeningRef.current = listen({
      onText: (text) => setQuestion(text.slice(0, MAX_LENGTH)),
      onQuestion: (text) => {
        setIsListening(false)
        ask(text.slice(0, MAX_LENGTH)) // the same way as a typed question
      },
      onProblem: (message) => {
        setIsListening(false)
        setError(message)
      },
    })
  }

  async function ask(q) {
    const trimmed = (q ?? question).trim()
    if (!trimmed || loading) return
    stopReading()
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
          maxLength={MAX_LENGTH}
          placeholder={isListening ? 'Listening…' : 'e.g. What is the current run rate?'}
          value={question}
          readOnly={isListening}
          onChange={(e) => setQuestion(e.target.value)}
        />
        {canListen() && (
          <button
            type="button"
            onClick={toggleListening}
            aria-label={isListening ? 'Stop listening and ask' : 'Ask by voice'}
            className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150 ${
              isListening
                ? 'border-pitch-400 bg-pitch-500/20 text-pitch-300'
                : 'border-night-700 text-night-300 hover:border-pitch-500 hover:text-pitch-300'
            }`}
          >
            {isListening ? (
              <span className="h-3.5 w-3.5 animate-pulse rounded-sm bg-pitch-400" aria-hidden="true" />
            ) : (
              <MicrophoneIcon />
            )}
          </button>
        )}
        <button type="submit" className="btn-primary" disabled={!question.trim() || loading || isListening}>
          {loading ? 'Thinking…' : 'Ask'}
        </button>
      </form>

      {/* Always on the page, so that screen readers notice when its text changes. */}
      <p role="status" className="mt-2 text-xs text-night-400">
        {isListening
          ? 'Listening… Ask your question now.'
          : canListen()
            ? 'Tap the microphone to ask by voice.'
            : 'To ask by voice, open this page in Chrome, Edge or Safari.'}
      </p>

      <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Suggested questions">
        {EXAMPLE_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => ask(q)}
            disabled={loading || isListening}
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
        {answer && !loading && !error && canSpeak() && (
          <button
            type="button"
            onClick={toggleReading}
            className="mt-2 py-1 text-xs font-medium text-pitch-400 underline"
          >
            {isReading ? 'Stop reading' : 'Read the answer aloud'}
          </button>
        )}
      </div>
    </section>
  )
}

function MicrophoneIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  )
}
