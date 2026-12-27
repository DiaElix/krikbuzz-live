// Voice for "Ask the match", with what the browser itself offers: it turns speech into text and
// reads text aloud. No key and no server code are needed. In some browsers, such as Chrome, the
// browser's own online service does the recognising.

const LANGUAGE = 'en-IN'
const LONGEST = 15000 // milliseconds of listening
const WAIT_FOR_END = 2000 // after stopping, if the browser does not say that it has ended

const PROBLEMS = {
  'not-allowed': 'The microphone is blocked. Allow it in your browser settings, or type your question.',
  'service-not-allowed': 'Voice is turned off in this browser or device. Please type your question.',
  'audio-capture': 'No microphone was found. Please type your question.',
  network: 'The browser could not reach its speech service. Try again, or type your question.',
}
const NOT_HEARD = 'I did not hear a question. Tap the microphone and try again, or type it.'
const NOT_WORKING = 'Voice did not work. Please type your question.'

// Chrome, Edge and Safari have it under the name with "webkit". Firefox does not have it.
const findRecognition = () => globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition

export const canListen = () => Boolean(findRecognition())
export const canSpeak = () => Boolean(globalThis.speechSynthesis && globalThis.SpeechSynthesisUtterance)

/**
 * Listens to one question. `onText(text)` gets the words heard so far, again and again. At the
 * end, exactly one of `onQuestion(text)` and `onProblem(message)` is called.
 *
 * Returns { stop, cancel }: `stop` uses what was heard, `cancel` ends without calling anything.
 */
export function listen({ onText, onQuestion, onProblem }) {
  const Recognition = findRecognition()
  const recognition = new Recognition()
  recognition.lang = LANGUAGE
  recognition.interimResults = true // show the words while the fan is still speaking

  let heard = ''
  let problem = null
  let isDone = false
  let timer = null

  const finish = () => {
    if (isDone) return
    isDone = true
    clearTimeout(timer)
    recognition.abort() // lets go of the microphone, also if the browser never said "end"
    if (problem) onProblem(problem)
    else if (heard) onQuestion(heard)
    else onProblem(NOT_HEARD)
  }
  const stop = () => {
    if (isDone) return
    recognition.stop()
    clearTimeout(timer)
    timer = setTimeout(finish, WAIT_FOR_END)
  }

  recognition.onresult = ({ results }) => {
    if (isDone) return
    heard = Array.from(results, ([best]) => best.transcript).join(' ').replace(/\s+/g, ' ').trim()
    onText(heard)
  }
  recognition.onerror = ({ error }) => {
    problem = error === 'no-speech' ? NOT_HEARD : (PROBLEMS[error] ?? NOT_WORKING)
  }
  recognition.onend = finish // the browser notices by itself when the fan stops speaking

  timer = setTimeout(stop, LONGEST)
  try {
    recognition.start() // the browser asks for permission the first time
  } catch {
    problem = NOT_WORKING
    setTimeout(finish)
  }

  return {
    stop,
    cancel() {
      if (isDone) return
      isDone = true
      clearTimeout(timer)
      recognition.abort()
    },
  }
}

/** Reads a text aloud and calls `onEnd` afterwards. Returns a function that stops it. */
export function speak(text, onEnd) {
  const speech = globalThis.speechSynthesis
  const utterance = new globalThis.SpeechSynthesisUtterance(text)
  utterance.lang = LANGUAGE
  utterance.onend = onEnd
  utterance.onerror = onEnd
  speech.cancel()
  speech.speak(utterance)
  return () => {
    utterance.onend = null
    utterance.onerror = null
    speech.cancel()
  }
}
