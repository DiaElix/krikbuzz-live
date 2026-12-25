import test from 'node:test'
import assert from 'node:assert/strict'
import { openConnection, readMessage } from '../src/services/liveConnection.js'

const MATCH = 'a'.repeat(24)
const SUBSCRIBED = { type: 'subscribed', matchId: MATCH, lastSequence: 7, missed: null }
const RESYNC = { type: 'resync', matchId: MATCH, lastSequence: 7 }
const UPDATE = {
  type: 'update',
  matchId: MATCH,
  from: 8,
  to: 9,
  deliveries: [{ sequence: 8 }, { sequence: 9 }],
  commentary: [{ sequence: 8 }, { sequence: 9 }, { sequence: 9 }],
  commentarySequence: 9,
  score: { match: { _id: MATCH }, innings: [{}], current: null, lastSequence: 9 },
  scoreSequence: 9,
}

// ---- Messages ----

test('messages in the form that the server sends are accepted', () => {
  const first = { ...UPDATE, from: 1, to: 1, deliveries: [{ sequence: 1 }] }
  const good = [
    SUBSCRIBED,
    { ...SUBSCRIBED, missed: { from: 1, to: 7 } },
    { ...SUBSCRIBED, missed: { from: 7, to: 7 } },
    { ...SUBSCRIBED, matchId: null, lastSequence: 0 },
    UPDATE,
    { ...first, commentary: [{ sequence: 0 }, { sequence: 1 }] }, // with the toss
    { ...UPDATE, score: { ...UPDATE.score, lastSequence: 30 }, scoreSequence: 30 },
    RESYNC,
    { ...RESYNC, matchId: null },
    { type: 'error', code: 'unavailable' },
  ]
  for (const message of good) {
    assert.deepEqual(readMessage(JSON.stringify(message)), message)
  }
})

test('any other message is refused', () => {
  const texts = ['', '{', 'null', '[]', '1', '"update"', '{}', '{"type":"constructor"}', undefined]
  const bad = [
    { type: 'ball', seq: 1 },
    { type: ['update'] },
    ...[undefined, 7, 'demo'].map((matchId) => ({ ...SUBSCRIBED, matchId })),
    ...[undefined, -1, 1.5, '7', null].map((lastSequence) => ({ ...SUBSCRIBED, lastSequence })),
    ...[undefined, true, 3, [1, 7], {}, { from: 0, to: 7 }, { from: 3, to: 6 }, { from: 8, to: 7 }].map(
      (missed) => ({ ...SUBSCRIBED, missed })
    ),
    { ...RESYNC, lastSequence: null },
    { ...UPDATE, matchId: null },
    { ...UPDATE, from: 7 },
    { ...UPDATE, from: 0 },
    { ...UPDATE, to: 10 },
    { ...UPDATE, from: 10, deliveries: [] },
    { ...UPDATE, deliveries: null },
    { ...UPDATE, deliveries: [null, { sequence: 9 }] },
    { ...UPDATE, deliveries: [{ sequence: 9 }, { sequence: 8 }] },
    { ...UPDATE, commentary: undefined },
    { ...UPDATE, commentary: [null] },
    { ...UPDATE, commentary: [{ sequence: 7 }] },
    { ...UPDATE, commentary: [{ sequence: 10 }] },
    { ...UPDATE, score: null },
    { ...UPDATE, score: { ...UPDATE.score, match: { _id: 'b'.repeat(24) } } }, // of another match
    { ...UPDATE, score: { ...UPDATE.score, innings: [null] } },
    { ...UPDATE, scoreSequence: 8 },
    { ...UPDATE, score: { ...UPDATE.score, lastSequence: 8 }, scoreSequence: 8 },
  ]
  for (const text of [...texts, ...bad.map((message) => JSON.stringify(message))]) {
    assert.equal(readMessage(text), null, text)
  }
})

// ---- The connection ----

const open = (t, { random = () => 0.5, createSocket } = {}) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const own = { sockets: [], messages: [], lost: 0, position: { matchId: MATCH, after: 7 } }
  const connection = openConnection({
    url: 'ws://test/ws',
    createSocket: (url) => {
      if (createSocket) createSocket()
      const socket = { url, sent: [], closes: 0 }
      socket.send = (text) => socket.sent.push(JSON.parse(text))
      socket.close = () => (socket.closes += 1)
      own.sockets.push(socket)
      return socket
    },
    position: () => own.position,
    onMessage: (message) => own.messages.push(message),
    onLost: () => (own.lost += 1),
    baseDelay: 2000,
    maxDelay: 15000,
    random,
  })
  t.after(() => connection.close())
  own.last = () => own.sockets.at(-1)
  own.says = (message) => own.last().onmessage({ data: JSON.stringify(message) })
  own.subscribes = () => {
    own.last().onopen()
    own.says(SUBSCRIBED)
  }
  return Object.assign(own, { connection, tick: (time) => t.mock.timers.tick(time) })
}

test('it subscribes once, with the match and the last ball of the page', (t) => {
  const own = open(t)
  assert.equal(own.last().url, 'ws://test/ws')
  assert.deepEqual(own.last().sent, [])
  own.last().onopen()
  assert.deepEqual(own.last().sent, [{ type: 'subscribe', match: 'demo', matchId: MATCH, after: 7 }])

  own.position = { matchId: MATCH, after: 9 }
  own.last().onclose()
  own.tick(2000)
  own.last().onopen()
  assert.deepEqual(own.last().sent, [{ type: 'subscribe', match: 'demo', matchId: MATCH, after: 9 }])
})

test('messages are passed on in order, but only after the answer, and never bad ones', (t) => {
  const own = open(t)
  own.last().onopen()
  own.says(UPDATE)
  own.says(SUBSCRIBED)
  own.says(UPDATE)
  own.last().onmessage({ data: 'nonsense' })
  own.says({ type: 'new', matchId: MATCH })
  own.says(SUBSCRIBED)
  own.says(RESYNC)
  assert.deepEqual(own.messages, [SUBSCRIBED, UPDATE, RESYNC])
  assert.equal(own.lost, 0)
})

test('the pauses are 2, 4, 8 and 15 s, until the page has caught up', (t) => {
  const own = open(t)
  const pauses = (list) => {
    for (const pause of list) {
      const count = own.sockets.length
      own.last().onclose()
      own.tick(pause - 1)
      assert.equal(own.sockets.length, count)
      own.tick(1)
      assert.equal(own.sockets.length, count + 1)
      own.subscribes() // being subscribed is not enough
    }
  }
  pauses([2000, 4000, 8000, 15000, 15000])
  own.connection.settle()
  pauses([2000, 4000])
})

test('the pauses vary by 20 % at most', (t) => {
  for (const [value, pause] of [[0, 1600], [1, 2400]]) {
    const own = open(t, { random: () => value })
    own.last().onclose()
    own.tick(pause - 1)
    assert.equal(own.sockets.length, 1)
    own.tick(1)
    assert.equal(own.sockets.length, 2)
    own.connection.close()
    t.mock.timers.reset()
  }
})

test('every kind of loss is noticed once, and the old socket is not heard any more', (t) => {
  const ways = {
    closed: (own) => own.last().onclose(),
    error: (own) => own.last().onerror(),
    refused: (own) => own.says({ type: 'error', code: 'unavailable' }),
    failed: (own) => own.connection.fail(),
  }
  for (const [name, lose] of Object.entries(ways)) {
    const own = open(t)
    own.subscribes()
    const [old] = own.sockets
    const { onclose, onerror } = old
    lose(own)
    onclose()
    onerror()
    own.connection.fail()
    assert.deepEqual([own.lost, old.closes, old.onmessage], [1, 1, null], name)
    own.tick(2000)
    assert.equal(own.sockets.length, 2)
    own.connection.close()
    t.mock.timers.reset()
  }
})

test('no answer within 15 s ends the connection, opened or not', (t) => {
  for (const isOpen of [false, true]) {
    const own = open(t)
    if (isOpen) own.last().onopen()
    own.tick(14999)
    assert.equal(own.lost, 0)
    own.tick(1)
    assert.equal(own.lost, 1)
    own.connection.close()
    t.mock.timers.reset()
  }
})

test('60 s of silence end the connection, and every message starts them again', (t) => {
  const own = open(t)
  own.tick(14000)
  own.subscribes()
  for (const message of [UPDATE, { type: 'new' }, RESYNC]) {
    own.tick(59999)
    own.says(message)
  }
  own.tick(59999)
  assert.equal(own.lost, 0)
  own.tick(1)
  assert.equal(own.lost, 1)
})

test('a socket that cannot even be made is tried again', (t) => {
  let isBroken = true
  const own = open(t, {
    createSocket: () => {
      if (isBroken) throw new Error('not allowed')
    },
  })
  assert.deepEqual([own.lost, own.sockets.length], [1, 0])
  isBroken = false
  own.tick(2000)
  assert.equal(own.sockets.length, 1)
})

test('closing at any moment leaves no socket, timer or message behind', (t) => {
  const moments = {
    connecting: () => {},
    open: (own) => own.last().onopen(),
    subscribed: (own) => own.subscribes(),
    pausing: (own) => own.last().onclose(),
    reconnecting: (own) => {
      own.last().onclose()
      own.tick(2000)
    },
  }
  for (const [name, reach] of Object.entries(moments)) {
    const own = open(t)
    reach(own)
    const { lost, sockets, messages } = own
    const [count, heard] = [sockets.length, messages.length]
    const { onclose } = own.last()
    own.connection.close()
    onclose?.() // the event that the browser had planned already
    own.connection.fail()
    own.connection.close()
    own.tick(600000)
    assert.deepEqual([own.lost, sockets.length, messages.length], [lost, count, heard], name)
    assert.ok(sockets.every(({ closes, onmessage }) => closes === 1 && onmessage === null), name)
    t.mock.timers.reset()
  }
})
