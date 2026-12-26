import { hasUnknownInnings, toFeed, toMatch, toPlayerNames } from './matchAdapter.js'

// Loads a match from the REST API and keeps it up to date, without React. The API functions
// and the live connection are passed in, so that tests can use their own.
//
// The data of a match, as the backend sends it, is kept as one object that is never changed,
// only replaced:
//   matchId, teams, score,
//   deliveries  the balls 1, 2, 3 and so on, without a gap
//   commentary  all texts of exactly these balls, and the one about the toss
//   askedFor    unknown innings IDs for which the score was loaded again already

const PAGE_SIZE = 100 // the most that the backend allows
const DEMO = 'demo'

const isCount = (value) => Number.isInteger(value) && value >= 0
const isRecord = (value) => typeof value === 'object' && value !== null

// An answer that does not look as agreed must not be shown as if it were complete.
const expect = (isRight) => {
  if (!isRight) throw new Error('The server sent an answer that this page does not understand.')
}

// ---- Single requests ----

// The first request decides whether the match exists. Its errors are marked with this.
const FIRST = Symbol('first request')

async function loadFirst(api, id, options) {
  let answer
  try {
    answer = await api.getMatch(id, options)
  } catch (error) {
    throw Object.assign(error, { [FIRST]: true })
  }
  const match = answer.data?.match
  expect(typeof match?._id === 'string')
  return match
}

async function loadScore(api, id, options) {
  const { data } = await api.getScore(id, options)
  expect(data?.match?._id === id && isCount(data.lastSequence))
  expect(Array.isArray(data.innings) && data.innings.every(isRecord))
  return data
}

// The balls after `known` balls, up to the one numbered `last`. No ball may be missing.
async function loadDeliveries(api, id, known, last, options) {
  const deliveries = []
  while (known + deliveries.length < last) {
    const after = known + deliveries.length
    const page = { after, limit: Math.min(PAGE_SIZE, last - after) }
    const { data } = await api.getDeliveries(id, page, options)
    const found = data?.deliveries
    expect(Array.isArray(found) && found.length > 0 && found.length <= page.limit)
    expect(found.every((ball, index) => ball?.sequence === after + index + 1))
    deliveries.push(...found)
  }
  return deliveries
}

// The texts of the same balls. They are read backwards, because "after" cannot reach the
// text about the toss, which has the number 0 and is read if no ball is known. The texts of
// one ball are always on the same page.
async function loadCommentary(api, id, known, last, options) {
  const pages = []
  const first = known === 0 ? 0 : known + 1
  for (let before = last + 1; before !== null && before > first; ) {
    const page = { before, limit: Math.min(PAGE_SIZE, before - first) }
    const { data } = await api.getCommentary(id, page, options)
    const { commentary, nextBefore } = data ?? {}
    expect(Array.isArray(commentary))
    expect(nextBefore === null || (Number.isInteger(nextBefore) && nextBefore > 0))
    expect(nextBefore === null || nextBefore < before) // otherwise this would never end
    const lowest = nextBefore ?? 0
    expect(commentary.every((entry) => entry?.sequence >= lowest && entry.sequence < before))
    pages.unshift(commentary)
    before = nextBefore
  }
  return pages.flat().filter(({ sequence }) => sequence >= first)
}

// The names of a team's players. A deleted team is null.
async function loadTeam(api, team, options) {
  if (!team?._id) return null
  try {
    const { data } = await api.getTeam(team._id, options)
    expect(Array.isArray(data?.team?.players) && data.team.players.every(isRecord))
    return data.team
  } catch (error) {
    if (error.response?.status === 404) return null
    throw error
  }
}

// ---- The data of a match ----

const nothingOf = (matchId, teams) => ({
  matchId,
  teams,
  score: null,
  deliveries: [],
  commentary: [],
  askedFor: new Set(),
})

// The players of both teams. Those of `known` teams are not loaded again.
const loadTeams = ({ team1, team2 }, known, api, options) =>
  Promise.all(
    [team1, team2].map(
      (team) => known.find((old) => old && old._id === team?._id) ?? loadTeam(api, team, options)
    )
  )

// Never replaces a score with an older one.
const newerScore = (shown, score) =>
  shown && shown.lastSequence > score.lastSequence ? shown : score

// Loads the score once more if `deliveries` name an innings that it does not have. If the
// innings stays unknown, its balls are shown separately.
async function explainInnings(api, data, deliveries, options) {
  const { innings } = data.score
  const unknown = deliveries.filter(
    (ball) => !data.askedFor.has(ball.inningsId) && hasUnknownInnings([ball], innings)
  )
  if (unknown.length === 0) return data
  const score = await loadScore(api, data.matchId, options)
  const askedFor = new Set([...data.askedFor, ...unknown.map(({ inningsId }) => inningsId)])
  return { ...data, score: newerScore(data.score, score), askedFor }
}

// Loads what is newer than `data`: the score, and every ball up to it.
//
// The score says how many balls to load, so balls bowled later are left out. The score
// itself can still be one ball ahead of them for a short time: the backend reads the match,
// with lastSequence, before the innings, and a ball can be saved in between.
async function loadNewer(api, data, options) {
  const { matchId, deliveries: old } = data
  const known = old.length
  const score = newerScore(data.score, await loadScore(api, matchId, options))
  let next = { ...data, score }
  const added = await loadDeliveries(api, matchId, known, score.lastSequence, options)
  next = await explainInnings(api, next, added, options)
  const loaded = known + added.length
  added.push(...(await loadDeliveries(api, matchId, loaded, next.score.lastSequence, options)))

  const last = known + added.length
  const texts = await loadCommentary(api, matchId, known, last, options)
  return {
    ...next,
    deliveries: [...old, ...added],
    commentary: known === 0 ? texts : [...data.commentary, ...texts],
  }
}

// Loads a whole match. `id` is a match ID or "demo". Only the first address knows "demo",
// so the others use the ID that it returns.
async function loadAll(api, id, options, knownTeams = []) {
  const match = await loadFirst(api, id, options)
  const [teams, data] = await Promise.all([
    loadTeams(match, knownTeams, api, options),
    loadNewer(api, nothingOf(match._id, []), options),
  ])
  return { ...data, teams }
}

// Adds an update whose balls follow those of `data`. Balls that are known are skipped.
function addUpdate(data, { deliveries, commentary, score }) {
  const known = data.deliveries.length
  const isNew = ({ sequence }) => sequence > known
  return {
    ...data,
    score: newerScore(data.score, score),
    deliveries: [...data.deliveries, ...deliveries.filter(isNew)],
    commentary: known === 0 ? commentary : [...data.commentary, ...commentary.filter(isNew)],
  }
}

// The same data in the form that the components expect.
function toView({ teams, score, deliveries, commentary }) {
  const playerNames = toPlayerNames(teams)
  const feed = toFeed({ deliveries, commentary, innings: score.innings, playerNames })
  return { match: toMatch(score), ...feed }
}

/** Loads everything about one match: { match, balls, notes, lastSequence }. */
export async function loadMatch(api, id, options = {}) {
  const data = await loadAll(api, id, options)
  return { ...toView(data), lastSequence: data.deliveries.length }
}

// ---- A page that shows a match ----

/**
 * What an error means for the page:
 * - "waiting": there is no demo match yet
 * - "notFound": the address names no match, so trying again is useless
 * - "unavailable": anything else, which may be over soon
 */
export function phaseOf(error, id) {
  const status = error[FIRST] ? error.response?.status : null
  if (id === DEMO) return status === 404 ? 'waiting' : 'unavailable'
  return status === 400 || status === 404 ? 'notFound' : 'unavailable'
}

// "live" says whether new balls arrive:
// - "off": never, because this is a saved match
// - "connecting": not yet
// - "live": yes
// - "delayed": the server cannot send them now, so they are loaded with REST from time to time
// - "reconnecting": not now, but they did
// - "unavailable": not now, and they never did. The page still keeps trying.
export const LOADING = {
  phase: 'loading',
  match: null,
  balls: [],
  notes: [],
  error: null,
  isRetrying: false,
  live: 'off',
  leaderboard: null, // the newest one that was sent, or null
}

/**
 * Loads a match and calls `onChange` with each new state. If that fails, it tries again by
 * itself, with growing pauses, except for "notFound".
 *
 * Then the demo match is kept up to date, if there is a `connect`. It gets { position,
 * onMessage, onLost } and returns { settle, fail, close }, as in liveConnection.js.
 *
 * `onExtra` gets each "chat" and "commentary" message, and null after each connection, because
 * some can have been missed before it.
 *
 * Returns { retry, close }.
 */
export function openMatch({
  api,
  id,
  onChange,
  onExtra = () => {},
  describeError,
  baseDelay,
  maxDelay,
  connect,
}) {
  const controller = new AbortController()
  const { signal } = controller
  const pauseAfter = (failures) => Math.min(baseDelay * 2 ** failures, maxDelay)
  let state = LOADING
  let data = null
  let timer = null
  let failures = 0
  let isBusy = false

  const change = (values) => {
    state = { ...state, ...values }
    onChange(state)
  }
  const show = (next, values) => {
    const view = toView(next)
    data = next
    change({ ...view, ...values })
  }

  const load = async () => {
    isBusy = true
    if (state.phase !== 'loading') change({ isRetrying: true })
    try {
      const loaded = await loadAll(api, id, { signal })
      if (signal.aborted) return
      const isLive = id === DEMO && connect !== undefined
      const live = isLive ? 'connecting' : 'off'
      show(loaded, { phase: 'ready', error: null, isRetrying: false, live })
      if (isLive) startLive()
    } catch (error) {
      if (signal.aborted) return
      const phase = phaseOf(error, id)
      if (phase !== 'notFound') {
        timer = setTimeout(load, pauseAfter(failures))
        failures += 1
      }
      change({ phase, error: describeError(error), isRetrying: false })
    } finally {
      isBusy = false
    }
  }

  // ---- Live updates ----

  let connection = null
  let hasBeenLive = false
  // What belongs to one connection. When that is lost, its requests are cancelled and its
  // messages forgotten. The next one starts from the data that is shown.
  let link = null
  const newLink = () => ({
    controller: new AbortController(),
    queue: Promise.resolve(), // messages are dealt with one after the other
    isDelayed: false, // after a resync, until an update has arrived
    recovery: null, // the timer of the next recovery
    recoveries: 0,
  })
  const endLink = () => {
    link?.controller.abort()
    clearTimeout(link?.recovery)
  }

  const setLive = (live) => {
    if (live !== state.live) change({ live })
  }

  // Runs `work` after everything that came before it on this connection. It must check
  // `options.signal` after its requests, before it shows or changes anything.
  const enqueue = (work, onError) => {
    const own = link
    const options = { signal: own.controller.signal }
    own.queue = own.queue.then(async () => {
      if (options.signal.aborted) return
      try {
        await work(options, own)
      } catch {
        if (!options.signal.aborted) onError(own)
      }
    })
  }
  const showIfOpen = (next, { signal: own }, values) => {
    own.throwIfAborted()
    show(next, values)
  }

  // Loads what is newer than what is shown, or the whole demo match if it is another one.
  const catchUp = async (options) => {
    const { _id } = await loadFirst(api, DEMO, options)
    const next =
      _id === data.matchId
        ? await loadNewer(api, data, options)
        : await loadAll(api, _id, options, data.teams)
    showIfOpen(next, options)
  }

  const onSubscribed = async ({ matchId, lastSequence }, options) => {
    // "missed" ends at lastSequence, and the server sends every ball after that. So the page
    // needs all balls up to there. Without "missed" it has them already, or it shows another
    // match. Then the demo match decides: it is new, or the server is still behind.
    const isKnown = matchId === data.matchId
    if (matchId !== null && (!isKnown || lastSequence > data.deliveries.length)) {
      await catchUp(options)
      options.signal.throwIfAborted()
      expect(matchId !== data.matchId || data.deliveries.length >= lastSequence)
    }
    hasBeenLive = true
    connection.settle()
    setLive('live')
  }

  const onUpdate = async (update, options, own) => {
    const { matchId, from, score } = update
    let next = data
    if (matchId !== data.matchId) {
      // A new match, or the end of an old one that this server had not sent yet. The page
      // must not go back to that.
      const { _id } = await loadFirst(api, DEMO, options)
      options.signal.throwIfAborted()
      if (_id === data.matchId) return
      if (_id !== matchId) {
        // The demo has moved on even further.
        return showIfOpen(await loadAll(api, _id, options, data.teams), options)
      }
      next = nothingOf(matchId, await loadTeams(score.match, data.teams, api, options))
    }
    if (from > next.deliveries.length + 1) {
      next = await loadNewer(api, next, options)
      expect(next.deliveries.length >= from - 1)
    }
    const known = next.deliveries.length
    next = addUpdate(next, update)
    next = await explainInnings(api, next, next.deliveries.slice(known), options)
    showIfOpen(next, options, { live: 'live' })
    clearTimeout(own.recovery)
    Object.assign(own, { isDelayed: false, recoveries: 0 })
  }

  // The server cannot read the next balls now. Perhaps REST can, so that is tried at once and
  // then again and again, until an update arrives or the connection ends. A failure is no
  // reason to connect again.
  const onResync = async (message, options, own) => {
    own.isDelayed = true
    setLive('delayed')
    await recover(options, own)
  }
  const recover = async (options, own) => {
    if (!own.isDelayed) return // an update came first
    await catchUp(options)
    planRecovery(own)
  }
  const planRecovery = (own) => {
    clearTimeout(own.recovery)
    own.recovery = setTimeout(() => enqueue(recover, planRecovery), pauseAfter(own.recoveries))
    own.recoveries += 1
  }

  const startLive = () => {
    link = newLink()
    connection = connect({
      position: () => ({ matchId: data.matchId, after: data.deliveries.length }),
      onMessage: (message) => {
        // These have nothing to do with the balls, so they do not wait for them.
        if (message.type === 'chat' || message.type === 'commentary') return onExtra(message)
        if (message.type === 'subscribed') onExtra(null)
        if (message.type === 'leaderboard') return change({ leaderboard: message.leaderboard })
        const work = { subscribed: onSubscribed, update: onUpdate, resync: onResync }[message.type]
        const onError = message.type === 'resync' ? planRecovery : () => connection.fail()
        enqueue((options, own) => work(message, options, own), onError)
      },
      onLost: () => {
        endLink()
        link = newLink()
        setLive(hasBeenLive ? 'reconnecting' : 'unavailable')
      },
    })
  }

  load()

  return {
    // Tries again now, unless it is loading already or has nothing to repair.
    retry() {
      if (isBusy || signal.aborted || !['waiting', 'unavailable'].includes(state.phase)) return
      clearTimeout(timer)
      load()
    },
    close() {
      controller.abort()
      clearTimeout(timer)
      endLink()
      connection?.close()
    },
  }
}
