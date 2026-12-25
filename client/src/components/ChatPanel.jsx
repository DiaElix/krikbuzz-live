import { useEffect, useRef, useState } from 'react'
import { matchApi, getErrorMessage } from '../services/api'
import { formatTime } from './CommentaryFeed'

export default function ChatPanel({ matchId, isAuthenticated }) {
  const [messages, setMessages] = useState([])
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState(null)
  const listRef = useRef(null)

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
  }, [messages])

  async function handleSubmit(event) {
    event.preventDefault()
    const trimmed = text.trim()
    if (!trimmed || sending) return
    setSending(true)
    setError(null)
    try {
      const { data } = await matchApi.postChat(matchId, trimmed)
      const saved = data?.message || data
      setMessages((prev) => [
        ...prev,
        {
          id: saved?.id || saved?._id || `local-${Date.now()}`,
          user: saved?.user || 'You',
          text: saved?.text || trimmed,
          createdAt: saved?.createdAt || new Date().toISOString(),
          own: true,
        },
      ])
      setText('')
    } catch (err) {
      setError(getErrorMessage(err))
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="card flex h-full flex-col" aria-label="Fan chat">
      <h2 className="card-title border-b border-night-800 px-4 py-3">Fan chat</h2>

      <div ref={listRef} className="min-h-[180px] flex-1 space-y-3 overflow-y-auto px-4 py-3" role="log" aria-live="polite">
        {messages.length === 0 ? (
          <p className="text-sm text-night-400">No messages yet. Start the conversation.</p>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className="animate-fade-up">
              <p className="text-xs text-night-400">
                <span className="font-semibold text-pitch-400">{msg.user}</span> · {formatTime(msg.createdAt)}
              </p>
              <p className="mt-0.5 text-sm text-night-100">{msg.text}</p>
            </div>
          ))
        )}
      </div>

      {error && (
        <p role="alert" className="mx-4 mb-2 rounded-lg bg-error/15 px-3 py-2 text-xs text-error-light">
          {error}
        </p>
      )}

      {isAuthenticated ? (
        <form onSubmit={handleSubmit} className="flex gap-2 border-t border-night-800 p-3">
          <label htmlFor="chat-input" className="sr-only">Chat message</label>
          <input
            id="chat-input"
            className="input flex-1"
            placeholder="Cheer for your team…"
            value={text}
            maxLength={280}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="submit" className="btn-primary" disabled={!text.trim() || sending}>
            {sending ? '…' : 'Send'}
          </button>
        </form>
      ) : (
        <p className="border-t border-night-800 p-3 text-center text-xs text-night-400">
          Log in to join the chat.
        </p>
      )}
    </section>
  )
}
