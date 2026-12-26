import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { openChat } from '../src/services/chat.js'
import { readMessage } from '../src/services/liveConnection.js'

const message = (seq) => ({ seq, text: `m${seq}` })
const settle = () => sleep(5)

// A server that has the messages 1 to `last`, and pages of 10.
const open = async (last, options) => {
  const server = { last, calls: [], fails: false, gate: null }
  const load = async (since) => {
    server.calls.push(since)
    if (server.fails) throw new Error('down')
    const from = since === undefined ? Math.max(server.last - 9, 1) : since + 1
    const messages = []
    for (let seq = from; seq <= server.last && messages.length < 10; seq++) messages.push(message(seq))
    const answer = { messages, hasMore: from + messages.length <= server.last }
    await server.gate // the answer can be older than what arrives live
    return answer
  }
  const page = { server, state: null }
  page.chat = openChat({ load, onChange: (state) => (page.state = state), retryAfter: 10, ...options })
  page.seqs = () => page.state.messages.map(({ seq }) => seq)
  await settle()
  return page
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

test('a new fan sees recent messages, and then each live one once', async () => {
  const { chat, seqs, server, state } = await open(12)
  assert.equal(state.isLoaded, true)
  assert.deepEqual(seqs(), range(3, 12))
  for (const seq of [13, 13, 12, 14, 5]) chat.receive(message(seq))
  assert.deepEqual(seqs(), range(3, 14))
  assert.equal(server.calls.length, 1)
})

test('an empty chat', async () => {
  const page = await open(0)
  assert.deepEqual(page.state, { messages: [], isLoaded: true, hasFailed: false })
  page.chat.receive(message(1))
  assert.deepEqual(page.seqs(), [1])
})

test('after a reconnect everything missed is loaded, also over several pages', async () => {
  const { chat, seqs, server } = await open(5)
  server.last = 40
  chat.refresh()
  await settle()
  assert.deepEqual(seqs(), range(1, 40))
  assert.deepEqual(server.calls, [undefined, 5, 15, 25, 35])
})

test('a gap is noticed and filled', async () => {
  const { chat, seqs, server } = await open(5)
  server.last = 8
  chat.receive(message(8))
  await settle()
  assert.deepEqual(seqs(), range(1, 8))
})

test('live messages while older ones are loading', async () => {
  const { chat, seqs, server } = await open(5)
  let release
  server.gate = new Promise((resolve) => (release = resolve))
  server.last = 7
  chat.refresh() // will answer with 6 and 7
  await settle()
  chat.receive(message(6))
  server.last = 9
  chat.receive(message(9)) // 7 and 8 are missing here
  release()
  await settle()
  assert.deepEqual(seqs(), range(1, 9))
})

test('a failure is shown and repaired', async () => {
  const page = await open(5)
  page.server.fails = true
  page.server.last = 7
  page.chat.refresh()
  await settle()
  assert.equal(page.state.hasFailed, true)
  page.server.fails = false
  await sleep(40)
  assert.deepEqual([page.state.hasFailed, page.seqs()], [false, range(1, 7)])
  page.chat.close()
})

test('a closed chat changes nothing any more', async () => {
  const { chat, seqs, server } = await open(5)
  server.last = 8
  chat.refresh()
  chat.close()
  chat.receive(message(6))
  await settle()
  assert.deepEqual(seqs(), range(1, 5))
})

test('chat messages from the live connection are checked', () => {
  const read = (value) => readMessage(JSON.stringify({ type: 'chat', message: value }))
  const good = { seq: 1, name: 'Asha', text: 'six', userId: 'u', createdAt: '2026-01-01T00:00:00Z' }
  assert.deepEqual(read(good).message, good)
  for (const bad of [null, {}, { ...good, seq: 0 }, { ...good, text: 5 }, { ...good, name: {} }]) {
    assert.equal(read(bad), null)
  }
})

test('AI commentary from the live connection is checked', () => {
  const read = (value) => readMessage(JSON.stringify({ type: 'commentary', matchId: 'a'.repeat(24), ...value }))
  assert.equal(read({ lines: [{ seq: 9, sequence: 1, text: 'Four!' }] }).lines.length, 1)
  for (const bad of [{}, { lines: [{ sequence: 1 }] }, { lines: [null] }, { matchId: 5, lines: [] }]) {
    assert.equal(read(bad), null)
  }
})
