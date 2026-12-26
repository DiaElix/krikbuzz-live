// Keeps the list of chat messages of one page complete, without React.
//
// The server numbers the messages of a match: 1, 2, 3... The page always knows the last
// number it has. A live message is added only if it is the next one. An older one is known
// already, and a later one means that something is missing. Then everything after the last
// known number is loaded. The same happens after each reconnect.

const MOST_SHOWN = 200

/**
 * `load(since)` returns { messages, hasMore }: the latest messages if since is undefined, or
 * those after it. `onChange` gets { messages, isLoaded, hasFailed } after each change.
 *
 * Returns { receive, refresh, close }.
 */
export function openChat({ load, onChange, retryAfter = 3000 }) {
  let state = { messages: [], isLoaded: false, hasFailed: false }
  let last // the number of the newest message, or undefined before the first answer
  let isClosed = false
  let isBusy = false
  let isAsked = false
  let timer = null

  const change = (values) => {
    state = { ...state, ...values }
    onChange(state)
  }
  const add = (messages) => {
    const fresh = messages.filter(({ seq }) => last === undefined || seq > last)
    if (fresh.length === 0) return
    last = fresh.at(-1).seq
    change({ messages: [...state.messages, ...fresh].slice(-MOST_SHOWN) })
  }

  const loadAll = async () => {
    for (let hasMore = true; hasMore && !isClosed; ) {
      const page = await load(last)
      if (isClosed) return
      if (!Array.isArray(page?.messages)) throw new Error('This answer is not as agreed.')
      add(page.messages)
      last ??= 0
      hasMore = page.hasMore === true && page.messages.length > 0
    }
  }

  // Loads what is missing. Never twice at the same time.
  const refresh = async () => {
    isAsked = true
    if (isBusy || isClosed) return
    isBusy = true
    clearTimeout(timer)
    try {
      while (isAsked && !isClosed) {
        isAsked = false
        await loadAll()
      }
      if (!isClosed && (!state.isLoaded || state.hasFailed)) {
        change({ isLoaded: true, hasFailed: false })
      }
    } catch {
      if (!isClosed) {
        if (!state.hasFailed) change({ hasFailed: true })
        timer = setTimeout(refresh, retryAfter)
      }
    } finally {
      isBusy = false
    }
  }

  refresh()

  return {
    receive(message) {
      if (isClosed) return
      if (last !== undefined && message.seq === last + 1) add([message])
      else if (last === undefined || message.seq > last) refresh()
    },
    refresh,
    close() {
      isClosed = true
      clearTimeout(timer)
    },
  }
}
