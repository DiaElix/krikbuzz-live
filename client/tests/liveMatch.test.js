import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import net from 'node:net'
import { duplexPair } from 'node:stream'
import { setImmediate } from 'node:timers'
import { openConnection } from '../src/services/liveConnection.js'
import { loadMatch, openMatch } from '../src/services/liveMatch.js'

const [MATCH, T1, T2, I1, I2, LOST] = ['9', 'a', 'b', 'c', 'd', 'e'].map((x) => x.repeat(24))
const TEAMS = [T1, T2].map((_id) => ({ _id, name: `Team ${_id[0]}`, shortName: _id[0], logo: '' }))
const httpError = (status, message = 'x') =>
  Object.assign(new Error(message), { response: { status, data: { message } } })

// Answers like the backend, for a match in which the second innings starts after `first` balls.
const pretendApi = ({ last = 0, first = last, inningsOf } = {}) => {
  const calls = []
  const idFor = inningsOf ?? ((sequence) => (sequence <= first ? I1 : I2))
  const api = {
    last,
    calls,
    innings: [I1, I2].map((inningsId, i) => ({ inningsId, inningsNumber: i + 1, runs: 1 })),
    match: { _id: MATCH, team1: TEAMS[0], team2: TEAMS[1], currentInnings: 1 },
    textOf: (sequence) => [{ _id: `t${sequence}`, sequence, eventType: 'normal', text: `Ball ${sequence}` }],
    getMatch: async (id) => ({ data: { match: api.match }, id }),
    getTeam: async (id) => ({ data: { team: { _id: id, players: [] } } }),
    getScore: async () => ({
      data: { match: api.match, innings: api.innings, current: null, lastSequence: api.last },
    }),
    getDeliveries: async (id, { after, limit }) => {
      const to = Math.min(after + limit, api.last)
      const deliveries = []
      for (let sequence = after + 1; sequence <= to; sequence++) {
        deliveries.push({ sequence, inningsId: idFor(sequence), overNumber: 0 })
      }
      return { data: { deliveries, nextAfter: to, hasMore: to < api.last } }
    },
    getCommentary: async (id, { before, limit }) => {
      const to = Math.min(before - 1, api.last)
      const from = Math.max(to - limit + 1, 0)
      const commentary = []
      for (let sequence = from; sequence <= to; sequence++) commentary.push(...api.textOf(sequence))
      return { data: { commentary, nextBefore: from > 0 ? from : null } }
    },
  }
  for (const [name, original] of Object.entries(api)) {
    if (!name.startsWith('get')) continue
    api[name] = async (...args) => {
      args.at(-1)?.signal?.throwIfAborted() // axios does not send a cancelled request either
      calls.push([name, ...args.slice(0, -1)])
      return original(...args)
    }
  }
  return api
}
const count = (api, name) => api.calls.filter(([called]) => called === name).length
const upTo = (last) => Array.from({ length: last }, (_, i) => i + 1)

test('every ball and text is loaded once, for any number of pages', async () => {
  for (const last of [0, 1, 99, 100, 101, 199, 200, 201, 250]) {
    const api = pretendApi({ last, first: 120 })
    const { balls, notes, lastSequence } = await loadMatch(api, 'demo')
    assert.equal(lastSequence, last)
    assert.deepEqual(balls.map(({ seq }) => seq), upTo(last))
    assert.deepEqual(balls.map(({ commentary }) => commentary), upTo(last).map((n) => `Ball ${n}`))
    assert.deepEqual(notes.map(({ text }) => text), ['Ball 0'], `${last} balls`) // the toss
    assert.deepEqual(balls.map(({ innings }) => innings), upTo(last).map((n) => (n <= 120 ? 1 : 2)))
    // Only the first request may use "demo".
    for (const [name, id] of api.calls) {
      if (name !== 'getTeam') assert.equal(id, name === 'getMatch' ? 'demo' : MATCH)
    }
  }
})

test('balls bowled while loading are left out, so the feed fits the score', async () => {
  const api = pretendApi({ last: 150 })
  const { getDeliveries } = api
  api.getDeliveries = async (...args) => {
    api.last += 1
    return getDeliveries(...args)
  }
  const { balls, notes } = await loadMatch(api, MATCH)
  assert.deepEqual(balls.map(({ seq }) => seq), upTo(150))
  assert.equal(notes.length, 1)
})

test('an unknown innings loads the score once more, which can explain it', async () => {
  const api = pretendApi({ last: 5, first: 3 })
  const all = api.innings
  api.innings = all.slice(0, 1)
  const { getDeliveries } = api
  api.getDeliveries = async (...args) => {
    const answer = await getDeliveries(...args)
    Object.assign(api, { innings: all, last: 6 }) // the next score is newer
    return answer
  }
  const { balls, match } = await loadMatch(api, MATCH)
  assert.equal(count(api, 'getScore'), 2)
  assert.deepEqual(balls.map(({ innings }) => innings), [1, 1, 1, 2, 2, 2])
  assert.equal(match.innings.length, 2)
})

test('if the innings stays unknown, only its own balls have none', async () => {
  const api = pretendApi({ last: 4, inningsOf: (n) => [I1, LOST, null, I2][n - 1] })
  const { balls } = await loadMatch(api, MATCH)
  assert.equal(count(api, 'getScore'), 2)
  assert.deepEqual(balls.map(({ innings }) => innings), [1, null, null, 2])
})

test('a missing innings ID alone does not load the score again', async () => {
  const api = pretendApi({ last: 2, inningsOf: () => null })
  await loadMatch(api, MATCH)
  assert.equal(count(api, 'getScore'), 1)
})

test('a deleted team only costs the names, but another error is reported', async () => {
  const api = pretendApi({ last: 1 })
  api.match = { ...api.match, team1: null }
  api.getTeam = async () => {
    throw httpError(404)
  }
  assert.equal((await loadMatch(api, MATCH)).balls[0].batsman, null)
  api.getTeam = async () => {
    throw httpError(500, 'broken')
  }
  await assert.rejects(loadMatch(api, MATCH), /broken/)
})

test('an answer with a gap or of another form is refused', async () => {
  const cases = {
    getMatch: ['<!doctype html>', {}, { match: null }, undefined],
    getScore: [
      '',
      { match: {}, innings: [] },
      { match: {}, innings: null, lastSequence: 1 },
      { match: { _id: MATCH }, innings: [null], lastSequence: 1 },
      { match: { _id: LOST }, innings: [], lastSequence: 1 },
    ],
    getDeliveries: [{}, { deliveries: [null] }, { deliveries: [] }, { deliveries: [{ sequence: 2 }, { sequence: 3 }] }],
    getCommentary: [
      {},
      { commentary: [], nextBefore: 4 }, // would go on forever
      { commentary: [], nextBefore: undefined },
      { commentary: [{ sequence: 9 }], nextBefore: null }, // not of this page
      { commentary: [null], nextBefore: null },
    ],
    getTeam: [{ team: null }, { team: { players: [null] } }],
  }
  for (const [name, answers] of Object.entries(cases)) {
    for (const data of answers) {
      const api = pretendApi({ last: 3 })
      api[name] = async () => ({ data })
      await assert.rejects(loadMatch(api, MATCH), /does not understand/, `${name} ${JSON.stringify(data)}`)
    }
  }
})

// ---- States and trying again ----

const settle = () => new Promise((resolve) => setImmediate(resolve))
const open = (t, api, id = 'demo') => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const states = []
  const session = openMatch({
    api,
    id,
    onChange: (state) => states.push(state),
    describeError: (error) => error.message,
    baseDelay: 2000,
    maxDelay: 15000,
  })
  t.after(() => session.close())
  return { session, states, now: () => states.at(-1) }
}
const failing = (error) => {
  const api = pretendApi({ last: 2 })
  const { getMatch } = api
  api.isDown = true
  api.getMatch = async (...args) => {
    if (!api.isDown) return getMatch(...args)
    api.calls.push(['failed'])
    throw error
  }
  return api
}

test('a match that loads is ready, and nothing is loaded again', async (t) => {
  const api = pretendApi({ last: 2 })
  const { session, states } = open(t, api)
  await settle()
  assert.deepEqual(states.map(({ phase }) => phase), ['ready'])
  assert.equal(states[0].balls.length, 2)
  session.retry()
  t.mock.timers.tick(60000)
  await settle()
  assert.equal(count(api, 'getMatch'), 1)
})

test('an unreachable server is tried again after 2, 4, 8, 15 and 15 s', async (t) => {
  const api = failing(new Error('no server'))
  const { states, now } = open(t, api)
  await settle()
  assert.deepEqual([now().phase, now().error, now().match], ['unavailable', 'no server', null])
  let tries = 1
  for (const pause of [2000, 4000, 8000, 15000, 15000]) {
    t.mock.timers.tick(pause - 1)
    await settle()
    assert.equal(count(api, 'failed'), tries)
    t.mock.timers.tick(1)
    assert.equal(now().isRetrying, true)
    await settle()
    assert.equal(count(api, 'failed'), ++tries)
    assert.equal(now().isRetrying, false)
  }
  assert.ok(states.every(({ match, balls }) => match === null && balls.length === 0)) // no sample
  api.isDown = false
  t.mock.timers.tick(15000)
  await settle()
  assert.deepEqual([now().phase, now().error, now().balls.length], ['ready', null, 2])
})

test('trying again by hand starts one attempt, and replaces the planned one', async (t) => {
  const api = failing(httpError(500, 'broken'))
  const { session, now } = open(t, api)
  await settle()
  assert.equal(now().phase, 'unavailable')
  session.retry()
  session.retry()
  await settle()
  assert.equal(count(api, 'failed'), 2)
  t.mock.timers.tick(3999)
  await settle()
  assert.equal(count(api, 'failed'), 2)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(count(api, 'failed'), 3)
})

test('without a demo match the page waits for one', async (t) => {
  const api = failing(httpError(404, 'There is no demo match'))
  const { now } = open(t, api)
  await settle()
  assert.deepEqual([now().phase, now().error], ['waiting', 'There is no demo match'])
  api.isDown = false
  t.mock.timers.tick(2000)
  await settle()
  assert.equal(now().phase, 'ready')
})

test('a wrong match ID is not tried again', async (t) => {
  for (const status of [400, 404]) {
    const api = failing(httpError(status, 'Invalid ID'))
    const { session, now } = open(t, api, 'nonsense')
    await settle()
    assert.deepEqual([now().phase, now().error], ['notFound', 'Invalid ID'])
    session.retry()
    t.mock.timers.tick(60000)
    await settle()
    assert.equal(count(api, 'failed'), 1)
    t.mock.timers.reset()
  }
})

test('a 404 after the match was found is a passing problem', async (t) => {
  const api = pretendApi({ last: 2 })
  api.getScore = async () => {
    throw httpError(404)
  }
  const { now } = open(t, api, MATCH)
  await settle()
  assert.equal(now().phase, 'unavailable')
})

test('after closing nothing is reported, requested or planned', async (t) => {
  const api = failing(new Error('no server'))
  let signal
  const { getMatch } = api
  api.getMatch = (id, options) => {
    signal = options.signal
    return getMatch(id, options)
  }
  const early = open(t, api)
  early.session.close()
  assert.equal(signal.aborted, true)
  await settle()
  assert.deepEqual(early.states, [])
  t.mock.timers.reset()

  const late = open(t, api)
  await settle()
  late.session.close()
  late.session.retry()
  t.mock.timers.tick(60000)
  await settle()
  assert.equal(late.states.length, 1)
  assert.equal(count(api, 'failed'), 2)
})

// ---- Live updates, with a pretend connection ----

const NEXT = 'f'.repeat(24)

// A page that has loaded `last` balls. `subscribes` and `sends` act as the server.
const openLive = async (t, options = {}, id = 'demo') => {
  const api = pretendApi({ last: 5, first: 100, ...options })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const own = { api, states: [], settled: 0, failed: 0, closed: 0, connects: 0 }
  const session = openMatch({
    api,
    id,
    onChange: (state) => own.states.push(state),
    describeError: (error) => error.message,
    baseDelay: 2000,
    maxDelay: 15000,
    connect: (handlers) => {
      own.connects += 1
      own.server = handlers
      return {
        settle: () => (own.settled += 1),
        fail: () => {
          own.failed += 1
          handlers.onLost()
        },
        close: () => (own.closed += 1),
      }
    },
  })
  t.after(() => session.close())
  await settle()
  Object.assign(own, {
    session,
    now: () => own.states.at(-1),
    balls: () => own.now().balls.map(({ seq }) => seq),
    says: (message) => own.server.onMessage(message),
    subscribes: (lastSequence = api.last, matchId = api.match._id) => {
      const known = own.server.position()
      const from = known.matchId === matchId ? known.after + 1 : 1
      const missed = from <= lastSequence ? { from, to: lastSequence } : null
      own.says({ type: 'subscribed', matchId, lastSequence, missed })
    },
    // The balls "from" to "to" are saved and sent.
    sends: (from, to = from, values = {}) => {
      api.last = Math.max(api.last, to)
      own.says(updateOf(api, from, to, values))
    },
  })
  api.calls.length = 0
  return own
}
const updateOf = (api, from, to, { runs = to, innings = api.innings, inningsId = I1 } = {}) => {
  const numbers = upTo(to).slice(from - 1)
  const match = api.match
  const shown = innings.map((entry) => ({ ...entry, runs }))
  return {
    type: 'update',
    matchId: match._id,
    from,
    to,
    deliveries: numbers.map((sequence) => ({ sequence, inningsId, overNumber: 0 })),
    commentary: (from === 1 ? [0, ...numbers] : numbers).flatMap((n) => api.textOf(n)),
    score: { match, innings: shown, current: null, lastSequence: to },
    scoreSequence: to,
  }
}
// Every ball with its own text, and the toss.
const assertComplete = (own, last) => {
  assert.deepEqual(own.balls(), upTo(last))
  assert.deepEqual(own.now().balls.map(({ commentary }) => commentary), upTo(last).map((n) => `Ball ${n}`))
  assert.deepEqual(own.now().notes.map(({ text }) => text), ['Ball 0'])
}
const newMatch = (api, last) => Object.assign(api, { last, match: { ...api.match, _id: NEXT } })
// Lets the next call of an API function wait. Returns how to go on.
const holds = (api, name) => {
  const original = api[name]
  let go
  const waits = new Promise((resolve) => (go = resolve))
  api[name] = async (...args) => {
    api[name] = original
    await waits
    return original(...args)
  }
  return go
}

test('it subscribes with what is shown, and is live without another request', async (t) => {
  const own = await openLive(t)
  assert.deepEqual(own.server.position(), { matchId: MATCH, after: 5 })
  assert.equal(own.now().live, 'connecting')
  own.subscribes()
  await settle()
  assert.deepEqual([own.now().live, own.settled, own.api.calls.length], ['live', 1, 0])
  own.sends(6)
  await settle()
  assertComplete(own, 6)
  assert.equal(own.now().match.innings[0].runs, 6)
  assert.equal(own.api.calls.length, 0)
})

test('missed balls are loaded, exactly and with their texts, before it is live', async (t) => {
  for (const missing of [1, 100, 101, 250]) {
    const own = await openLive(t)
    own.api.last = 5 + missing
    const go = holds(own.api, 'getScore')
    own.subscribes()
    await settle()
    assert.deepEqual([own.now().live, own.settled], ['connecting', 0])
    go()
    await settle()
    assertComplete(own, 5 + missing)
    assert.deepEqual([own.now().live, own.settled], ['live', 1])
    own.session.close()
    t.mock.timers.reset()
  }
})

test('updates that arrive during catching up wait, and are applied in order', async (t) => {
  const own = await openLive(t)
  own.api.last = 8
  const go = holds(own.api, 'getDeliveries')
  own.subscribes()
  own.sends(9)
  own.sends(10, 12)
  await settle()
  assert.deepEqual(own.balls(), upTo(5))
  go()
  await settle()
  assertComplete(own, 12)
  // REST had some of them already, but nothing is shown twice or out of order.
  for (const { balls } of own.states) assert.deepEqual(balls.map(({ seq }) => seq), upTo(balls.length))
})

test('repeated and overlapping updates add only what is new', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  own.sends(6, 7)
  own.sends(6, 7)
  own.sends(4, 9)
  own.sends(1, 3)
  await settle()
  assertComplete(own, 9)
  assert.equal(own.api.calls.length, 0)
})

test('a gap is filled with REST before the update is applied', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  own.sends(9)
  own.sends(10)
  await settle()
  assertComplete(own, 10)
  for (const { balls } of own.states) assert.deepEqual(balls.map(({ seq }) => seq), upTo(balls.length))
  assert.deepEqual([own.failed, own.now().live], [0, 'live'])
})

test('if the gap cannot be filled, it connects again and nothing of the update is shown', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  await settle()
  own.api.getScore = async () => {
    throw httpError(500)
  }
  own.sends(9)
  own.sends(6)
  await settle()
  assert.deepEqual([own.failed, own.now().live, own.balls()], [1, 'reconnecting', upTo(5)])
  assert.equal(own.settled, 1)
})

test('failing to catch up does not count as success, and never being live is told apart', async (t) => {
  const own = await openLive(t)
  const { getScore } = own.api
  own.api.getScore = async () => {
    throw httpError(500)
  }
  own.api.last = 7
  own.subscribes()
  await settle()
  assert.deepEqual([own.settled, own.failed, own.now().live], [0, 1, 'unavailable'])
  own.api.getScore = getScore
  own.subscribes()
  await settle()
  assertComplete(own, 7)
  assert.deepEqual([own.settled, own.now().live], [1, 'live'])
  own.server.onLost()
  assert.equal(own.now().live, 'reconnecting')
})

test('REST that has fewer balls than the server announced is not enough', async (t) => {
  const own = await openLive(t)
  own.subscribes(8)
  await settle()
  assert.deepEqual([own.settled, own.failed], [0, 1])
})

test('an older score never replaces a newer one', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  const { api } = own
  const newest = updateOf(api, 6, 7).score // the server sends the newest score with every part
  own.says({ ...updateOf(api, 6, 6), score: newest, scoreSequence: 7 })
  own.says(updateOf(api, 6, 6, { runs: 1 }))
  await settle()
  assert.deepEqual([own.balls(), own.now().match.innings[0].runs], [upTo(6), 7])
  own.says(updateOf(api, 7, 7, { runs: 8 })) // just as new
  await settle()
  assert.equal(own.now().match.innings[0].runs, 8)
})

test('a new match that starts with its first ball replaces the old one', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  newMatch(own.api, 1)
  own.sends(1)
  await settle()
  assert.equal(own.now().match._id, NEXT)
  assertComplete(own, 1)
  // The players are known, so only the check is needed.
  assert.deepEqual(own.api.calls, [['getMatch', 'demo']])
  own.sends(2)
  await settle()
  assertComplete(own, 2)
  assert.equal(own.api.calls.length, 1)
  assert.deepEqual(own.server.position(), { matchId: NEXT, after: 2 })
})

test('a new match whose start was missed is loaded with REST', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  newMatch(own.api, 5)
  own.sends(5)
  await settle()
  assert.equal(own.now().match._id, NEXT)
  assertComplete(own, 5)

  own.session.close()
  t.mock.timers.reset()

  const other = await openLive(t)
  newMatch(other.api, 3)
  other.subscribes()
  await settle()
  assert.equal(other.now().match._id, NEXT)
  assertComplete(other, 3)
  assert.equal(other.now().live, 'live')
})

test('late news of an old match never brings that match back', async (t) => {
  const own = await openLive(t)
  // The page loaded a new match, and the server is still at the end of the one before it.
  const old = { ...own.api, match: { ...own.api.match, _id: LOST } }
  own.subscribes(20, LOST)
  own.says(updateOf(old, 21, 22))
  own.says(updateOf(old, 1, 3))
  await settle()
  assert.ok(own.states.every(({ match }) => match._id === MATCH))
  assertComplete(own, 5)
  // Then it goes through the new match from its first ball.
  own.sends(1, 4)
  own.sends(5, 7)
  await settle()
  assertComplete(own, 7)
  assert.deepEqual([own.now().live, own.failed], ['live', 0])
})

test('an update of a match that is over already leads to the newest match', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  const between = { ...own.api, match: { ...own.api.match, _id: LOST } }
  newMatch(own.api, 2)
  own.says(updateOf(between, 1, 1))
  await settle()
  assert.ok(own.states.every(({ match }) => match._id !== LOST))
  assert.equal(own.now().match._id, NEXT)
  assertComplete(own, 2)
})

test('an unknown innings in an update loads the score once, and stays apart if it stays unknown', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  own.sends(6, 6, { inningsId: LOST })
  own.sends(7, 7, { inningsId: LOST })
  own.sends(8, 8, { inningsId: null })
  await settle()
  assert.equal(count(own.api, 'getScore'), 1)
  assert.deepEqual(own.now().balls.map(({ innings }) => innings), [1, 1, 1, 1, 1, null, null, null])
  assert.equal(own.failed, 0)

  // The reload can also explain it.
  own.api.innings = [...own.api.innings, { inningsId: NEXT, inningsNumber: 3, runs: 0 }]
  own.sends(9, 9, { inningsId: NEXT, innings: own.api.innings.slice(0, 2) })
  await settle()
  assert.equal(count(own.api, 'getScore'), 2)
  assert.equal(own.now().balls.at(-1).innings, 3)
})

test('a resync loads with REST at once, and again until an update arrives', async (t) => {
  const own = await openLive(t)
  const resync = { type: 'resync', matchId: MATCH, lastSequence: 5 }
  own.subscribes()
  own.api.last = 6
  own.says(resync)
  await settle()
  assertComplete(own, 6)
  assert.equal(own.now().live, 'delayed')

  let { getScore } = own.api
  own.api.getScore = async () => {
    throw httpError(500)
  }
  const tries = () => count(own.api, 'getMatch')
  assert.equal(tries(), 1)
  for (const [index, pause] of [2000, 4000, 8000, 15000, 15000].entries()) {
    if (index === 3) Object.assign(own.api, { getScore, last: 8 }) // it can be read again
    t.mock.timers.tick(pause - 1)
    await settle()
    assert.equal(tries(), index + 1)
    t.mock.timers.tick(1)
    await settle()
    assert.equal(tries(), index + 2)
    assert.equal(own.now().live, 'delayed')
  }
  assertComplete(own, 8)
  assert.equal(own.failed, 0) // no reason to connect again

  own.sends(7, 9)
  await settle()
  assert.equal(own.now().live, 'live')
  t.mock.timers.tick(60000)
  await settle()
  assert.equal(tries(), 6)
  assertComplete(own, 9)

  own.says({ ...resync, matchId: null }) // the next problem starts with short pauses again
  await settle()
  t.mock.timers.tick(2000)
  await settle()
  assert.equal(tries(), 8)
})

test('a recovery that waits behind an update does not delay the page again', async (t) => {
  const own = await openLive(t)
  own.subscribes()
  own.says({ type: 'resync', matchId: MATCH, lastSequence: 5 })
  await settle()
  const go = holds(own.api, 'getMatch')
  own.says({ ...updateOf(own.api, 1, 1), matchId: LOST }) // occupies the queue
  own.sends(6)
  t.mock.timers.tick(2000)
  await settle()
  go()
  await settle()
  assert.equal(own.now().live, 'live')
  t.mock.timers.tick(60000)
  await settle()
  assert.equal(count(own.api, 'getMatch'), 2) // the resync, and the check of the other match
})

test('what a lost connection still had to do is forgotten', async (t) => {
  const own = await openLive(t)
  let signal
  const go = holds(own.api, 'getScore')
  const { getScore } = own.api
  own.api.getScore = (id, options) => {
    signal = options.signal
    return getScore(id, options)
  }
  own.api.last = 7
  own.subscribes()
  own.sends(8)
  await settle()
  const before = own.states.length
  own.server.onLost()
  assert.equal(signal.aborted, true)
  go()
  await settle()
  assert.equal(own.states.length, before + 1) // only that the connection was lost
  assert.deepEqual([own.settled, own.failed, own.balls()], [0, 0, upTo(5)])
  own.subscribes()
  await settle()
  assertComplete(own, 8)
})

test('closing during any request leaves nothing behind', async (t) => {
  const situations = {
    subscribed: (own) => {
      own.api.last = 7
      own.subscribes()
    },
    update: (own) => own.sends(9),
    'new match': (own) => {
      newMatch(own.api, 1)
      own.sends(1)
    },
    resync: (own) => own.says({ type: 'resync', matchId: MATCH, lastSequence: 5 }),
    lost: (own) => own.server.onLost(),
    'between recoveries': async (own) => {
      own.says({ type: 'resync', matchId: MATCH, lastSequence: 5 })
      await settle()
    },
  }
  for (const [name, start] of Object.entries(situations)) {
    for (const held of ['getMatch', 'getScore', 'getDeliveries', 'getCommentary']) {
      const own = await openLive(t)
      const go = name === 'between recoveries' ? () => {} : holds(own.api, held)
      await start(own)
      await settle()
      const [states, calls] = [own.states.length, own.api.calls.length]
      own.session.close()
      go()
      own.sends(20)
      await settle()
      t.mock.timers.tick(600000)
      await settle()
      assert.deepEqual([own.states.length, own.closed, own.failed], [states, 1, 0], `${name}, ${held}`)
      // At most the request that was waiting is still counted here.
      assert.ok(own.api.calls.length <= calls + 1, `${name}, ${held}`)
      t.mock.timers.reset()
    }
  }
})

test('a saved match has no connection, and the demo match none before it is loaded', async (t) => {
  const saved = await openLive(t, {}, MATCH)
  assert.deepEqual([saved.connects, saved.now().phase, saved.now().live], [0, 'ready', 'off'])
  saved.session.close()
  assert.equal(saved.closed, 0)
  t.mock.timers.reset()

  const api = failing(httpError(404))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let connects = 0
  const connect = () => {
    connects += 1
    return { close() {} }
  }
  const delays = { baseDelay: 2000, maxDelay: 15000 }
  const describeError = () => 'x'
  const session = openMatch({ api, id: 'demo', onChange() {}, describeError, ...delays, connect })
  await settle()
  assert.equal(connects, 0)
  api.isDown = false
  t.mock.timers.tick(2000)
  await settle()
  assert.equal(connects, 1)
  session.close()
})

// ---- With the real backend ----
//
// The simulator, the REST controllers and the live updates of the server run here, on the
// pretend database of the server's own tests. Nothing listens on a port: both ends of each
// WebSocket are joined in memory, and any use of the network fails.

const server = createRequire(new URL('../../server/tests/x.js', import.meta.url))
const MODELS = ['Team', 'Player', 'Match', 'Innings', 'Delivery', 'Commentary', 'Simulation']

const startBackend = (t) => {
  const refuseNetwork = () => {
    throw new Error('This test must not use the network')
  }
  t.mock.method(net.Socket.prototype, 'connect', refuseNetwork)
  t.mock.method(net.Server.prototype, 'listen', refuseNetwork)
  server('./setup') // makes connecting to a database impossible
  const fakeCollection = server('./fakeCollection')
  const { DEMO_TEAMS } = server('../simulator/demoData')
  const { playTurn } = server('../simulator/playTurn')
  const { createLiveUpdates } = server('../realtime/socket')
  const matches = server('../controllers/matchController')
  const scores = server('../controllers/scoreController')
  const teams = server('../controllers/teamController')
  const { WebSocket } = server('ws')

  const models = Object.fromEntries(MODELS.map((name) => [name, server(`../models/${name}`)]))
  const docs = Object.fromEntries(MODELS.map((name) => [name, []]))
  docs.Team = DEMO_TEAMS.map(({ record }) => new models.Team(record).toObject())
  docs.Player = DEMO_TEAMS.flatMap(({ players }) =>
    players.map((player) => new models.Player(player).toObject())
  )
  docs.Simulation = [{ _id: 'demo', match: null, nextBallAt: new Date(0), turn: 0 }]
  fakeCollection.fakeTransactions()
  const own = { docs, beforeRequest: async () => {}, sockets: [], errors: [] }
  for (const [name, Model] of Object.entries(models)) {
    const unique = Model.schema.indexes().filter(([, options]) => options.unique)
    fakeCollection(Model, docs[name], { uniqueKeys: unique.map(([key]) => Object.keys(key)) })
  }

  // In MongoDB, a transaction sees the data as it was at one moment. The pretend database
  // cannot do that, so transactions and REST requests take turns here.
  let last = Promise.resolve()
  const inTurn = (work) => {
    last = last.then(work, work)
    return last
  }
  const { connection } = server('mongoose')
  const transaction = connection.transaction.bind(connection)
  t.mock.method(connection, 'transaction', (...args) => inTurn(() => transaction(...args)))

  // Far ahead, so the live updates look for a new ball only when they are woken.
  let clock = Date.now() + 1e9
  own.play = () => {
    clock += 3000
    return playTurn({ clock: () => clock, random: () => 0.963 }) // only catches: 20 balls
  }

  // The API functions of the page, answered directly by the controllers.
  const ask = async (controller, id, query, { signal }) => {
    await own.beforeRequest()
    signal.throwIfAborted()
    let body
    const texts = Object.entries(query).map(([name, value]) => [name, String(value)])
    const req = { params: { id }, query: Object.fromEntries(texts) }
    try {
      const res = { json: (value) => (body = JSON.stringify(value)) }
      await inTurn(() => controller(req, res))
    } catch (error) {
      throw httpError(error.status ?? 500, error.message)
    }
    return { data: JSON.parse(body) }
  }
  own.api = {
    getMatch: (id, options) =>
      ask(id === 'demo' ? scores.getDemoMatch : matches.getMatch, id, {}, options),
    getScore: (id, options) => ask(scores.getScore, id, {}, options),
    getDeliveries: (id, page, options) => ask(scores.getDeliveries, id, page, options),
    getCommentary: (id, page, options) => ask(scores.getCommentary, id, page, options),
    getTeam: (id, options) => ask(teams.getTeam, id, {}, options),
  }

  const live = createLiveUpdates({ logError: (line) => own.errors.push(line) })
  own.wake = live.wake
  let serverEnd
  own.createSocket = (url) => {
    if (own.isDown) throw new Error('The server cannot be reached')
    const [near, far] = duplexPair()
    far.once('data', (head) => {
      const [first, ...lines] = String(head).split('\r\n')
      const [method, path] = first.split(' ')
      const pairs = lines.filter(Boolean).map((line) => line.split(': '))
      const headers = Object.fromEntries(pairs.map(([name, value]) => [name.toLowerCase(), value]))
      const req = Object.assign(far, { method, url: path, headers })
      live.handleUpgrade(req, far, new Uint8Array())
    })
    const socket = new WebSocket(url, { createConnection: () => near, perMessageDeflate: false })
    own.sockets.push(socket)
    serverEnd = far
    return socket
  }
  // A real network tells both ends. Two ends in memory do not tell each other.
  own.cut = () => {
    own.sockets.at(-1).terminate()
    serverEnd.destroy()
  }
  // Plays balls while the page has no connection.
  own.playUnseen = async (count) => {
    own.isDown = true
    own.cut()
    for (let ball = 0; ball < count; ball++) await own.play()
    for (let step = 0; step < 60; step++) await settle() // the server notices it too
    own.isDown = false
  }
  t.after(() => live.close())
  return own
}

const until = async (condition, message) => {
  const end = performance.now() + 5000
  while (!condition()) {
    assert.ok(performance.now() < end, message())
    await settle()
  }
}

// A page on this backend. It checks every state that it is given.
const openPage = (t, backend) => {
  const own = { state: null, seen: [] }
  const onChange = (state) => {
    own.state = state
    if (state.phase !== 'ready') return
    const { match, balls } = state
    assert.deepEqual(balls.map(({ seq }) => seq), upTo(balls.length))
    if (own.seen.at(-1)?.id !== match._id) {
      assert.ok(own.seen.every(({ id }) => id !== match._id), 'The page went back to an old match')
      own.seen.push({ id: match._id, count: 0 })
    }
    assert.ok(balls.length >= own.seen.at(-1).count, 'The page lost balls')
    own.seen.at(-1).count = balls.length
  }
  const session = openMatch({
    api: backend.api,
    id: 'demo',
    // An error in here would only look like a failed request, so it is kept.
    onChange: (state) => {
      try {
        onChange(state)
      } catch (error) {
        own.error ??= error
      }
    },
    describeError: (error) => error.message,
    baseDelay: 1,
    maxDelay: 5,
    connect: (handlers) =>
      openConnection({
        url: 'ws://in-memory.invalid/ws',
        createSocket: backend.createSocket,
        baseDelay: 1,
        maxDelay: 5,
        ...handlers,
      }),
  })
  t.after(() => session.close())
  // Waits until the page shows exactly what is saved.
  own.isRight = async () => {
    const idNow = () => String(backend.docs.Simulation[0].match)
    const saved = (name) => backend.docs[name].filter(({ match }) => String(match) === idNow())
    const isThere = () => {
      if (own.error) return true
      backend.wake() // otherwise the server can take 5 s to look for a ball
      const { match, balls, live } = own.state ?? {}
      return match?._id === idNow() && balls.length === saved('Delivery').length && live === 'live'
    }
    await until(isThere, () => `${own.state?.live}, ${own.state?.balls.length} balls`)
    assert.ifError(own.error)
    const { match, balls, notes } = own.state
    assert.equal(balls.length + notes.length, saved('Commentary').length)
    assert.ok(balls.every(({ commentary, batsman, bowler }) => commentary && batsman && bowler))
    const stored = saved('Innings')
    assert.equal(match.innings.length, stored.length)
    for (const { inningsNumber, runs, wickets, _id } of stored) {
      const shown = match.innings.find(({ number }) => number === inningsNumber)
      assert.deepEqual([shown.runs, shown.wickets], [runs, wickets])
      const ownBalls = saved('Delivery').filter(({ innings }) => innings.equals(_id))
      const numbers = balls.filter(({ innings }) => innings === inningsNumber).map(({ seq }) => seq)
      assert.deepEqual(numbers, ownBalls.map(({ sequence }) => sequence))
    }
  }
  return own
}

test('real backend: every ball of three matches is shown, without any request', async (t) => {
  const backend = startBackend(t)
  await backend.play()
  const page = openPage(t, backend)
  await page.isRight()
  let requests = 0
  backend.beforeRequest = async () => {
    requests += 1
  }
  let over = 0
  while (over < 3) {
    const { isMatchOver } = await backend.play()
    backend.wake()
    await page.isRight()
    if (isMatchOver) over += 1
  }
  assert.equal(page.seen.length, 3)
  assert.equal(requests, 2) // whether each new match is the demo match
  assert.equal(backend.sockets.length, 1)
  assert.deepEqual(backend.errors, [])
})

test('real backend: nothing is lost if the connection is cut at any request', async (t) => {
  const backend = startBackend(t)
  await backend.play()
  const page = openPage(t, backend)
  await page.isRight()
  let cuts = 0
  // Away for some balls, up to whole matches. Then the connection is cut again at the given
  // request, just after another ball was saved.
  for (const away of [1, 3, 25]) {
    for (let moment = 1; ; moment++) {
      await backend.playUnseen(away)
      let requests = 0
      let isCut = false
      backend.beforeRequest = async () => {
        requests += 1
        if (requests !== moment) return
        isCut = true
        await backend.play()
        backend.wake()
        backend.cut()
      }
      await page.isRight()
      backend.beforeRequest = async () => {}
      await backend.play()
      backend.wake()
      await page.isRight()
      if (!isCut) break
      cuts += 1
    }
  }
  assert.ok(cuts >= 9, `${cuts} cuts`)
})

test('real backend: balls saved during any request are shown once', async (t) => {
  const backend = startBackend(t)
  await backend.play()
  const page = openPage(t, backend)
  await page.isRight()
  for (let round = 0; round < 12; round++) {
    await backend.playUnseen(1)
    const { length } = backend.sockets
    let requests = 0
    backend.beforeRequest = async () => {
      requests += 1
      await backend.play()
      backend.wake()
    }
    const isBack = () => backend.sockets.length > length && page.state.live === 'live'
    await until(() => page.error || isBack(), () => page.state.live)
    assert.ok(requests >= 4, `${requests} requests`)
    backend.beforeRequest = async () => {}
    await backend.play()
    backend.wake()
    await page.isRight()
  }
})

test('real backend: a damaged ball delays the updates, and its repair ends that', async (t) => {
  const backend = startBackend(t)
  const { Delivery } = backend.docs
  await backend.play()
  const page = openPage(t, backend)
  await page.isRight()
  await backend.play()
  await backend.play()
  const [lost] = Delivery.splice(1, 1)
  backend.wake()
  await until(() => page.state.live === 'delayed', () => page.state.live)
  assert.equal(page.state.balls.length, 1)
  const { length } = backend.sockets
  Delivery.splice(1, 0, lost)
  // REST alone repairs the page, before the server sends anything.
  await until(() => page.state.balls.length === 3, () => `${page.state.balls.length} balls`)
  assert.equal(page.state.live, 'delayed')
  await backend.play()
  backend.wake()
  await page.isRight()
  assert.equal(backend.sockets.length, length)
})
