import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ballChip,
  hasUnknownInnings,
  recentOvers,
  runRate,
  toFeed,
  toMatch,
  toPlayerNames,
} from '../src/services/matchAdapter.js'

const [T1, T2, I1, I2, P1, P2, P3] = ['a', 'b', 'c', 'd', 'e', 'f', '1'].map((x) => x.repeat(24))
const TEAM1 = { _id: T1, name: 'Demo Comets', shortName: 'DCOM', logo: '' }
const TEAM2 = { _id: T2, name: 'Demo Rockets', shortName: 'DROC', logo: '' }

const inningsOf = (inningsId, inningsNumber, values = {}) => ({
  inningsId,
  inningsNumber,
  battingTeam: inningsNumber === 1 ? T1 : T2,
  bowlingTeam: inningsNumber === 1 ? T2 : T1,
  runs: 50,
  wickets: 2,
  overs: 6.3,
  balls: 39,
  extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0 },
  status: 'in_progress',
  ...values,
})
const BOTH = [inningsOf(I1, 1), inningsOf(I2, 2)]
const scoreOf = (values = {}) => ({
  match: {
    _id: '9'.repeat(24),
    team1: TEAM1,
    team2: TEAM2,
    format: 'T20',
    venue: 'Demo Oval',
    status: 'live',
    currentInnings: 2,
    result: '',
  },
  innings: BOTH,
  current: { inningsNumber: 2, target: 51 },
  lastSequence: 0,
  ...values,
})
const deliveryOf = (sequence, values = {}) => ({
  sequence,
  inningsId: I1,
  overNumber: 0,
  ballNumber: 1,
  batter: P1,
  nonStriker: P2,
  bowler: P3,
  runs: 0,
  extras: 0,
  extraType: null,
  isWicket: false,
  wicketType: null,
  dismissedPlayer: null,
  isLegalDelivery: true,
  ...values,
})
const playerNames = new Map([[P1, 'Ann'], [P2, 'Ben'], [P3, 'Cy']])
const feedOf = (deliveries, commentary = [], innings = BOTH) =>
  toFeed({ deliveries, commentary, innings, playerNames })
const ballOf = (values) => feedOf([deliveryOf(1, values)]).balls[0]

test('a score becomes a match with teams by ID, and only the current innings has a target', () => {
  const match = toMatch(scoreOf())
  assert.equal(match.name, 'Demo Comets vs Demo Rockets')
  assert.deepEqual(match.teams[T1], { name: 'Demo Comets', short: 'DCOM', color: '#2bdb8d' })
  assert.deepEqual(match.teams[T2], { name: 'Demo Rockets', short: 'DROC', color: '#2e90fa' })
  assert.deepEqual(match.innings.map(({ number, target }) => [number, target]), [[1, null], [2, 51]])
  assert.equal(match.currentInnings, 2)
})

test('missing teams, innings and values stay unknown and do not become 0', () => {
  const { match } = scoreOf()
  const empty = toMatch({ match: { ...match, team1: null }, innings: [], current: null })
  assert.equal(empty.name, 'Unknown team vs Demo Rockets')
  assert.deepEqual([Object.keys(empty.teams), empty.innings], [[T2], []])

  const damaged = inningsOf(null, null, { runs: null, balls: null, overs: null })
  const [shown] = toMatch(scoreOf({ innings: [damaged] })).innings
  assert.deepEqual([shown.number, shown.runs, shown.balls, shown.target], [null, null, null, null])
})

test('a delivery becomes a ball with names, an over from 1 and a readable extra', () => {
  assert.deepEqual(ballOf({ overNumber: 4, ballNumber: 3, extras: 1, extraType: 'noBall', runs: 4 }), {
    seq: 1,
    inningsId: I1,
    innings: 1,
    over: 5,
    ballInOver: 3,
    runs: 4,
    extras: 1,
    extra: 'no-ball',
    wicket: false,
    dismissal: null,
    batsman: 'Ann',
    bowler: 'Cy',
    commentary: '',
  })
  const extras = ['wide', 'noBall', 'bye', 'legBye', null].map((extraType) => ballOf({ extraType }).extra)
  assert.deepEqual(extras, ['wide', 'no-ball', 'bye', 'leg-bye', null])
  const unknown = ballOf({ batter: null, bowler: '2'.repeat(24), overNumber: null, runs: null })
  assert.deepEqual(
    [unknown.batsman, unknown.bowler, unknown.over, unknown.runs],
    [null, null, null, null]
  )
})

test('a dismissal names the player only if it is not the batter who faced the ball', () => {
  const out = { isWicket: true, wicketType: 'caught', dismissedPlayer: P1 }
  assert.equal(ballOf(out).dismissal, 'Caught')
  assert.equal(ballOf({ ...out, wicketType: 'runOut', dismissedPlayer: P2 }).dismissal, 'Run out (Ben)')
  assert.equal(ballOf({ ...out, wicketType: null }).dismissal, 'Out')
})

test('an unknown or missing innings ID never leads to an innings', () => {
  const innings = [inningsOf(null, 1), inningsOf(I2, 2)]
  const deliveries = [null, undefined, '', I1, I2].map((inningsId, i) => deliveryOf(i + 1, { inningsId }))
  const { balls } = feedOf(deliveries, [], innings)
  assert.deepEqual(balls.map((ball) => ball.innings), [null, null, null, null, 2])
  assert.equal(hasUnknownInnings(deliveries.slice(0, 3), innings), false)
  assert.equal(hasUnknownInnings(deliveries, innings), true)
  assert.equal(hasUnknownInnings(deliveries, BOTH), false)
})

test('commentary is joined by sequence, and summaries become notes of their own', () => {
  const entry = (sequence, eventType, text, _id = `t${sequence}${eventType}`) => ({ _id, sequence, eventType, text })
  const { balls, notes } = feedOf(
    [deliveryOf(1), deliveryOf(2), deliveryOf(3)],
    [
      entry(0, 'normal', 'Demo Comets won the toss.'),
      entry(1, 'normal', 'Cy to Ann: no run.'),
      entry(2, 'wicket', 'Another style of text.'),
      entry(2, 'inningsBreak', 'Demo Comets finish on 50 for 2.'),
      entry(3, null, 'Of an unknown type', null),
      entry(3, 'normal', null),
    ]
  )
  assert.deepEqual(balls.map((ball) => ball.commentary), ['no run.', 'Another style of text.', ''])
  assert.deepEqual(notes, [
    { key: 't0normal', seq: 0, title: 'Before the match', text: 'Demo Comets won the toss.' },
    { key: 't2inningsBreak', seq: 2, title: 'Innings break', text: 'Demo Comets finish on 50 for 2.' },
    { key: '3-4', seq: 3, title: 'Update', text: 'Of an unknown type' },
  ])
})

test('player names come from both teams, and a deleted team has none', () => {
  const names = toPlayerNames([{ players: [{ _id: P1, name: 'Ann' }, { _id: null, name: 'x' }] }, null])
  assert.deepEqual([...names], [[P1, 'Ann']])
})

test('chips show wickets, runs and every kind of extra', () => {
  const chip = (values) => Object.values(ballChip({ runs: 0, extras: 0, extra: null, ...values }))
  assert.deepEqual(chip({}), ['chip-dot', '0'])
  assert.deepEqual(chip({ runs: 2 }), ['chip-run', '2'])
  assert.deepEqual(chip({ runs: 4 }), ['chip-four', '4'])
  assert.deepEqual(chip({ runs: 6 }), ['chip-six', '6'])
  assert.deepEqual(chip({ runs: 1, wicket: true }), ['chip-wicket', 'W'])
  assert.deepEqual(chip({ extra: 'wide', extras: 1 }), ['chip-run', 'wd'])
  assert.deepEqual(chip({ extra: 'wide', extras: 5 }), ['chip-run', '5wd'])
  assert.deepEqual(chip({ extra: 'no-ball', extras: 1 }), ['chip-run', 'nb'])
  assert.deepEqual(chip({ extra: 'no-ball', extras: 1, runs: 6 }), ['chip-six', '6nb'])
  assert.deepEqual(chip({ extra: 'bye', extras: 4 }), ['chip-run', '4b'])
  assert.deepEqual(chip({ extra: 'leg-bye', extras: 1 }), ['chip-run', '1lb'])
  assert.deepEqual(chip({ runs: null }), ['chip-dot', '?'])
  // The sample data has no "extras".
  assert.deepEqual(Object.values(ballChip({ runs: 1, extra: 'wide' })), ['chip-run', 'wd'])
})

test('recent overs keep the innings apart, newest first, six at most', () => {
  const deliveries = []
  const add = (inningsId, overNumber) =>
    deliveries.push(deliveryOf(deliveries.length + 1, { inningsId, overNumber }))
  for (let over = 0; over < 8; over++) add(I1, over), add(I1, over)
  add(I2, 0)
  add(I2, 0)
  const { balls } = feedOf(deliveries)
  const overs = recentOvers([...balls].reverse())
  assert.deepEqual(overs.map(({ innings, over }) => [innings, over]), [[2, 1], [1, 8], [1, 7], [1, 6], [1, 5], [1, 4]])
  assert.deepEqual(overs[0].balls.map(({ seq }) => seq), [17, 18])
})

test('balls without an innings are not put together, and those with an unknown one are', () => {
  const ids = [null, null, '7'.repeat(24), '7'.repeat(24), '8'.repeat(24), I1]
  const { balls } = feedOf(ids.map((inningsId, i) => deliveryOf(i + 1, { inningsId })))
  const overs = recentOvers(balls)
  assert.deepEqual(overs.map((over) => over.balls.map(({ seq }) => seq)), [[6], [5], [3, 4], [2], [1]])
  assert.deepEqual(overs.map(({ innings }) => innings), [1, null, null, null, null])
})

test('the run rate counts balls, not whole overs', () => {
  assert.equal(runRate({ runs: 50, balls: 39, overs: 6.3 }), '7.69')
  assert.equal(runRate({ runs: 148, overs: 16.3 }), '8.97') // the sample data has no balls
  assert.equal(runRate({ runs: 4, balls: 1, overs: 0.1 }), '24.00')
  assert.equal(runRate({ runs: 1, balls: 0, overs: 0 }), '0.00')
  assert.equal(runRate({ runs: null, balls: 6 }), '—')
  assert.equal(runRate({ runs: 6, balls: null, overs: null }), '—')
  assert.equal(runRate(undefined), '0.00')
})

test('the next over is the one that has not started', () => {
  const next = ({ number = 1, balls, bowler = null, status = 'live' }) =>
    toMatch({
      match: { team1: null, team2: null, status },
      innings: [{ inningsId: 'x', inningsNumber: number, balls }],
      current: { inningsNumber: number, bowler, target: null },
    }).nextOver
  const bowler = { _id: 'b', name: 'B' }
  assert.deepEqual(next({ balls: 0 }), { innings: 1, over: 0 })
  assert.deepEqual(next({ balls: 0, bowler }), { innings: 1, over: 1 }) // only a wide so far
  assert.deepEqual(next({ balls: 5, bowler }), { innings: 1, over: 1 })
  assert.deepEqual(next({ balls: 6 }), { innings: 1, over: 1 }) // between two overs
  assert.deepEqual(next({ balls: 113, bowler }), { innings: 1, over: 19 })
  assert.deepEqual(next({ balls: 114, bowler }), { innings: 2, over: 0 })
  assert.equal(next({ number: 2, balls: 114, bowler }), null)
  assert.equal(next({ balls: 5, bowler, status: 'completed' }), null)
  assert.equal(next({ balls: null, bowler }), null)
})
