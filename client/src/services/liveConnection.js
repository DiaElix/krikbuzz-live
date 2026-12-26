// The WebSocket connection of the demo match: subscribing, checking what arrives, and
// connecting again. It knows nothing about the match itself. The protocol is described in
// server/realtime/socket.js.

export const ANSWER_WITHIN = 15000 // the server itself may take 10 s
// Browsers do not show the server's pings, so a dead connection only looks silent. A match
// has a ball every few seconds.
export const SILENT_AFTER = 60000
const JITTER = 0.2 // up to 20 % shorter or longer, so that viewers do not all return at once

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isMatchId = (value) => typeof value === 'string' && /^[0-9a-f]{24}$/.test(value)
const isCount = (value) => Number.isInteger(value) && value >= 0

// What the server says is missing: null, or { from, to } with both ends included. The last
// one is always lastSequence.
const isMissed = (missed, last) =>
  missed === null ||
  (isRecord(missed) && isCount(missed.from) && missed.from >= 1 && missed.from <= last && missed.to === last)

const CHECKS = {
  subscribed: ({ matchId, lastSequence, missed }) =>
    (matchId === null || isMatchId(matchId)) && isCount(lastSequence) && isMissed(missed, lastSequence),

  update: ({ matchId, from, to, deliveries, commentary, score, scoreSequence }) =>
    isMatchId(matchId) &&
    isCount(from) &&
    from >= 1 &&
    isCount(to) &&
    Array.isArray(deliveries) &&
    deliveries.length > 0 &&
    deliveries.length === to - from + 1 &&
    deliveries.every((ball, index) => isRecord(ball) && ball.sequence === from + index) &&
    Array.isArray(commentary) &&
    // The text about the toss has the number 0 and comes with the first ball.
    commentary.every(
      (entry) =>
        isRecord(entry) && entry.sequence >= (from === 1 ? 0 : from) && entry.sequence <= to
    ) &&
    isRecord(score) &&
    score.match?._id === matchId &&
    Array.isArray(score.innings) &&
    score.innings.every(isRecord) &&
    score.lastSequence === scoreSequence &&
    scoreSequence >= to,

  // Without a match, matchId is null.
  resync: ({ matchId, lastSequence }) =>
    (matchId === null || isMatchId(matchId)) && isCount(lastSequence),

  // The demo's new leaderboard, after an over was scored.
  leaderboard: ({ leaderboard }) => Array.isArray(leaderboard) && leaderboard.every(isRecord),

  // The AI commentary of balls that came before.
  commentary: ({ matchId, lines }) =>
    isMatchId(matchId) &&
    Array.isArray(lines) &&
    lines.every((line) => isRecord(line) && isCount(line.sequence) && typeof line.text === 'string'),

  // A new chat message. Its seq counts the chat messages, not the balls.
  chat: ({ message }) =>
    isRecord(message) &&
    isCount(message.seq) &&
    message.seq >= 1 &&
    typeof message.name === 'string' &&
    typeof message.text === 'string',

  error: () => true,
}

// Returns the message, or null if it is not as described in the protocol.
export function readMessage(text) {
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(message) || !Object.hasOwn(CHECKS, message.type)) return null
  return CHECKS[message.type](message) ? message : null
}

/**
 * Connects, subscribes, and keeps doing so until close().
 *
 * - `createSocket(url)` returns a WebSocket
 * - `position()` returns { matchId, after }: the match and the last ball that the page has
 * - `onMessage(message)` gets "subscribed" first, then every other message
 * - `onLost()` is called when a connection has ended. The next one starts by itself.
 *
 * Returns:
 * - settle(): the page has caught up, so the next pause is a short one again
 * - fail(): gives this connection up, because the page could not catch up
 * - close()
 */
export function openConnection({
  url,
  createSocket,
  position,
  onMessage,
  onLost,
  baseDelay,
  maxDelay,
  random = Math.random,
}) {
  let socket = null
  let isSubscribed = false
  let isClosed = false
  let failures = 0
  let watchdog = null // ends a connection that says nothing
  let pause = null // until the next attempt

  // Nothing that an old socket still says is heard after this.
  const drop = () => {
    clearTimeout(watchdog)
    if (!socket) return
    const old = socket
    socket = null
    Object.assign(old, { onopen: null, onmessage: null, onclose: null, onerror: () => {} })
    try {
      old.close()
    } catch {
      // It was closed already.
    }
  }

  const lose = () => {
    if (isClosed || pause !== null) return
    drop()
    const delay = Math.min(baseDelay * 2 ** failures, maxDelay)
    failures += 1
    pause = setTimeout(connect, Math.round(delay * (1 - JITTER + 2 * JITTER * random())))
    onLost()
  }

  const watch = (wait) => {
    clearTimeout(watchdog)
    watchdog = setTimeout(lose, wait)
  }

  const receive = ({ data }) => {
    const message = readMessage(data)
    if (message?.type === 'error') return lose() // the server closes the connection too
    if (isSubscribed) watch(SILENT_AFTER)
    if (!message) return // the next good update shows whether anything is missing
    const isAnswer = message.type === 'subscribed'
    if (isAnswer === isSubscribed) return // it comes once, and before everything else
    if (isAnswer) {
      isSubscribed = true
      watch(SILENT_AFTER)
    }
    onMessage(message)
  }

  function connect() {
    pause = null
    isSubscribed = false
    try {
      socket = createSocket(url)
    } catch {
      return lose()
    }
    const own = socket
    watch(ANSWER_WITHIN)
    own.onopen = () => {
      const { matchId, after } = position()
      own.send(JSON.stringify({ type: 'subscribe', match: 'demo', matchId, after }))
    }
    own.onmessage = receive
    own.onclose = lose
    own.onerror = lose
  }
  connect()

  return {
    settle() {
      failures = 0
    },
    fail: lose,
    close() {
      isClosed = true
      clearTimeout(pause)
      drop()
    },
  }
}
