import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { matchApi, getErrorMessage, getFieldErrors } from '../services/api'
import { openChat } from '../services/chat'
import { useAuth } from '../context/AuthContext'
import { formatTime } from './CommentaryFeed'

const MAX_LENGTH = 280 // as on the server
const POLL_EVERY = 5000 // only while there is no live connection
const EMPTY = { messages: [], isLoaded: false, hasFailed: false }

// `subscribeExtras(listener)` calls the listener with each live message that is not about a ball,
// and with null after each reconnect, when some can be missing.
export default function ChatPanel({ matchId, isLive, subscribeExtras, isSampleMode }) {
  const { isAuthenticated, user } = useAuth()
  const [chat, setChat] = useState(EMPTY)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState(null)
  const listRef = useRef(null)
  const isAtEndRef = useRef(true) // a fan who scrolled up to read is not pulled down
  const sessionRef = useRef(null)

  useEffect(() => {
    setChat(EMPTY)
    if (isSampleMode) return
    const session = openChat({
      load: async (since) => (await matchApi.getChat(matchId, since)).data,
      onChange: setChat,
    })
    sessionRef.current = session
    const unsubscribe = subscribeExtras((message) => {
      if (!message) session.refresh()
      else if (message.type === 'chat') session.receive(message.message)
    })
    return () => {
      sessionRef.current = null
      unsubscribe()
      session.close()
    }
  }, [matchId, subscribeExtras, isSampleMode])

  useEffect(() => {
    if (isLive || isSampleMode) return
    const timer = setInterval(() => sessionRef.current?.refresh(), POLL_EVERY)
    return () => clearInterval(timer)
  }, [isLive, isSampleMode])

  const { messages, isLoaded, hasFailed } = chat
  useEffect(() => {
    if (isAtEndRef.current) listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [messages])

  function handleScroll({ currentTarget: list }) {
    isAtEndRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 40
  }

  async function handleSubmit(event) {
    event.preventDefault()
    const trimmed = text.trim()
    if (!trimmed || sending) return
    setSending(true)
    setError(null)
    try {
      const { data } = await matchApi.postChat(matchId, trimmed)
      isAtEndRef.current = true
      sessionRef.current?.receive(data.message) // it also comes live, but counts once
      setText('')
    } catch (err) {
      setError(getFieldErrors(err).text ?? getErrorMessage(err)) // the text stays, to change it
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="card flex flex-col" aria-label="Fan chat">
      <h2 className="card-title border-b border-night-800 px-4 py-3">Fan chat</h2>

      <div
        ref={listRef}
        onScroll={handleScroll}
        className="h-72 space-y-3 overflow-y-auto px-4 py-3"
        role="log"
        aria-live="polite"
        aria-label="Chat messages"
        tabIndex={0}
      >
        {isSampleMode ? (
          <p className="text-sm text-night-300">Chat needs the live backend connection.</p>
        ) : messages.length > 0 ? (
          messages.map((message) => (
            <div key={message.seq} className="animate-fade-up">
              <p className="break-words text-xs text-night-400">
                <span className="font-semibold text-pitch-400">{message.name}</span>
                {message.userId === user?._id && ' (you)'} · {formatTime(message.createdAt)}
              </p>
              {/* React shows this as plain text, so HTML in it cannot run. */}
              <p className="mt-0.5 break-words text-sm text-night-100" dir="auto">{message.text}</p>
            </div>
          ))
        ) : (
          <p className="text-sm text-night-300">
            {isLoaded ? 'No messages yet. Start the conversation.' : hasFailed ? '' : 'Loading messages…'}
          </p>
        )}
      </div>

      {hasFailed && (
        <p role="status" className="px-4 pb-2 text-xs text-ember-300">
          New messages cannot be loaded right now. Trying again…
        </p>
      )}
      {error && (
        <p role="alert" className="mx-4 mb-2 rounded-lg bg-error/15 px-3 py-2 text-xs text-error-light">
          {error}
        </p>
      )}

      {isSampleMode ? null : isAuthenticated ? (
        <form onSubmit={handleSubmit} className="flex gap-2 border-t border-night-800 p-3">
          <label htmlFor="chat-input" className="sr-only">Chat message</label>
          <input
            id="chat-input"
            className="input min-w-0 flex-1"
            placeholder="Cheer for your team…"
            autoComplete="off"
            value={text}
            maxLength={MAX_LENGTH}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" className="btn-primary" disabled={!text.trim() || sending}>
            {sending ? 'Sending…' : 'Send'}
          </button>
        </form>
      ) : (
        <p className="border-t border-night-800 p-3 text-center text-xs text-night-300">
          <Link to="/login" className="font-medium text-pitch-400 underline">Log in</Link> to join the chat.
        </p>
      )}
    </section>
  )
}
