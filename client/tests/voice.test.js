import test, { afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { canListen, canSpeak, listen, speak } from '../src/services/voice.js'

// A browser's speech recognition that hears what the test tells it.
class FakeRecognition {
  constructor() {
    FakeRecognition.last = this
    this.calls = []
  }
  start() {
    this.calls.push('start')
  }
  stop() {
    this.calls.push('stop')
  }
  abort() {
    this.calls.push('abort')
  }
  hear(...texts) {
    this.onresult({ results: texts.map((transcript) => [{ transcript }]) })
  }
}

const begin = () => {
  globalThis.webkitSpeechRecognition = FakeRecognition
  const events = []
  const session = listen({
    onText: (text) => events.push(['text', text]),
    onQuestion: (text) => events.push(['question', text]),
    onProblem: (message) => events.push(['problem', message]),
  })
  return { session, events, browser: FakeRecognition.last }
}

afterEach(() => {
  mock.timers.reset()
  delete globalThis.webkitSpeechRecognition
  delete globalThis.speechSynthesis
  delete globalThis.SpeechSynthesisUtterance
})

test('a browser without speech is noticed', () => {
  assert.equal(canListen(), false)
  assert.equal(canSpeak(), false)
  globalThis.webkitSpeechRecognition = FakeRecognition
  assert.equal(canListen(), true)
})

test('the words are shown while speaking, and the question comes once at the end', () => {
  const { events, browser } = begin()
  browser.hear('who is')
  browser.hear('who is the', ' top scorer ')
  browser.onend()
  browser.onend()
  assert.deepEqual(events, [
    ['text', 'who is'],
    ['text', 'who is the top scorer'],
    ['question', 'who is the top scorer'],
  ])
})

test('a refused microphone and silence give a message, and never a question', () => {
  for (const [error, expected] of [['not-allowed', /blocked/], ['no-speech', /did not hear/], ['strange', /did not work/]]) {
    const { events, browser } = begin()
    browser.onerror({ error })
    browser.onend()
    assert.equal(events.length, 1)
    assert.equal(events[0][0], 'problem')
    assert.match(events[0][1], expected)
  }
  const { events, browser } = begin()
  browser.onend()
  assert.match(events[0][1], /did not hear/)
})

test('stopping uses what was heard, even if the browser never says that it has ended', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const { session, events, browser } = begin()
  browser.hear('run rate')
  session.stop()
  mock.timers.tick(2000)
  assert.deepEqual(events.at(-1), ['question', 'run rate'])
  assert.deepEqual(browser.calls, ['start', 'stop', 'abort'])
})

test('listening ends by itself after 15 seconds', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const { events } = begin()
  mock.timers.tick(15000)
  mock.timers.tick(2000)
  assert.match(events[0][1], /did not hear/)
})

test('after cancelling, nothing is called', () => {
  const { session, events, browser } = begin()
  session.cancel()
  browser.hear('run rate')
  browser.onend()
  assert.deepEqual(events, [])
})

test('an answer is read aloud, and stopping it does not report an end', () => {
  const spoken = []
  let cancelled = 0
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text
    }
  }
  globalThis.speechSynthesis = { speak: (utterance) => spoken.push(utterance), cancel: () => cancelled++ }
  let ended = 0
  const stop = speak('The score is 39.', () => ended++)
  assert.equal(spoken[0].text, 'The score is 39.')
  spoken[0].onend()
  assert.equal(ended, 1)
  stop()
  assert.equal(spoken[0].onend, null)
  assert.equal(cancelled, 2)
})
