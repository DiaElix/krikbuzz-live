// Asks Google's Gemini for short answers in JSON. Whoever uses it must work without it too:
// every failure is a GeminiError, and it never takes longer than the time that was given.
//
// Google's models are often overloaded for a moment, and each has its own quota. So if the
// first model does not answer, the second one is asked in the time that is left.
const DEFAULT_MODELS = "gemini-3.5-flash-lite,gemini-3.1-flash-lite";
const ADDRESS = "https://generativelanguage.googleapis.com/v1beta/models";
const FAILURES_ALLOWED = 3; // in a row, before a pause
const SHORT_PAUSE = 30 * 1000;
const LONG_PAUSE = 10 * 60 * 1000;

// Its message never holds the key, the question or the answer, so it may be logged.
class GeminiError extends Error {
  constructor(message, { isRefusal = false } = {}) {
    super(message);
    this.name = "GeminiError";
    this.isRefusal = isRefusal; // Gemini did not want to read this input at all
  }
}

// Tests pass their own functions.
const createGemini = ({
  getKey = () => process.env.GEMINI_API_KEY,
  getModels = () => (process.env.GEMINI_MODELS || DEFAULT_MODELS).split(","),
  request = fetch,
  clock = Date.now,
  log = (line) => console.error(line),
} = {}) => {
  // While a model is down or out of quota, it is not asked, so nobody waits for nothing.
  const states = new Map();
  const stateOf = (model) => {
    if (!states.has(model)) {
      states.set(model, { pausedUntil: 0, failures: 0, quotaPause: SHORT_PAUSE });
    }
    return states.get(model);
  };
  const isPaused = (model) => clock() < stateOf(model).pausedUntil;

  const pause = (model, time, reason) => {
    Object.assign(stateOf(model), { pausedUntil: clock() + time, failures: 0 });
    log(`Gemini: ${model} ${reason}. Not asked again for ${time / 1000} s`);
  };
  const failed = (model, reason) => {
    const state = stateOf(model);
    state.failures++;
    if (state.failures >= FAILURES_ALLOWED) pause(model, SHORT_PAUSE, reason);
    return new GeminiError(reason);
  };

  const askModel = async (model, text, timeout) => {
    let response;
    let body;
    try {
      response = await request(`${ADDRESS}/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": getKey() },
        signal: AbortSignal.timeout(timeout), // also ends the reading of the answer
        body: text,
      });
      body = await response.json();
    } catch (error) {
      throw failed(model, error?.name === "TimeoutError" ? "did not answer in time" : "is not reachable");
    }

    const { status } = response;
    const state = stateOf(model);
    if (status === 429) {
      // Google names the limit, for example "GenerateRequestsPerDay... = 500".
      const [limit] = (body?.error?.details ?? []).flatMap(({ violations }) => violations ?? []);
      const name = String(limit?.quotaId ?? "").replace(/[^\w-]/g, "").slice(0, 80);
      pause(model, state.quotaPause, `is out of quota (${name} ${Number(limit?.quotaValue) || ""})`);
      state.quotaPause = Math.min(state.quotaPause * 2, LONG_PAUSE);
      throw new GeminiError("is out of quota");
    }
    if (status >= 400 && status < 500) {
      pause(model, LONG_PAUSE, `refused the request (${status}), check the key and the model`);
      throw new GeminiError("refused the request");
    }
    if (status !== 200) throw failed(model, `answered ${status}`);

    Object.assign(state, { failures: 0, quotaPause: SHORT_PAUSE });
    if (body?.promptFeedback?.blockReason) {
      throw new GeminiError("did not accept the input", { isRefusal: true });
    }
    try {
      const { content, finishReason } = body.candidates[0];
      if (finishReason !== "STOP") throw new Error();
      return JSON.parse(content.parts.map((part) => part.text ?? "").join(""));
    } catch {
      throw new GeminiError("gave an answer that is not usable");
    }
  };

  /**
   * `instruction` says what to do, and `data` is what to do it with. They are sent in separate
   * fields, and data is written as JSON, so that a text in it cannot pass as an instruction.
   * `models` names the models to ask, if not the usual ones. `timeout` is for all of them together. Returns an object as described by `schema`, which the
   * caller must still check.
   */
  const ask = async ({ instruction, data, schema, timeout, maxTokens = 200, temperature = 0, models: only }) => {
    if (!getKey()) throw new GeminiError("GEMINI_API_KEY is not set");
    const text = JSON.stringify({
      systemInstruction: { parts: [{ text: instruction }] },
      contents: [{ role: "user", parts: [{ text: JSON.stringify(data) }] }],
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,
        responseMimeType: "application/json",
        responseSchema: schema,
      },
    });

    const models = (only ?? getModels()).filter((model) => !isPaused(model));
    const end = performance.now() + timeout;
    let problem = new GeminiError("Paused");
    for (const [index, model] of models.entries()) {
      // Each one may use an equal part of the time that is left, and the last one all of it.
      const share = Math.floor((end - performance.now()) / (models.length - index));
      if (share <= 0) break;
      try {
        return await askModel(model, text, share);
      } catch (error) {
        problem = error;
        if (error.isRefusal) break; // another model would read the same
      }
    }
    throw problem;
  };

  // Whether asking makes sense now.
  const isReady = (models = getModels()) => Boolean(getKey()) && models.some((model) => !isPaused(model));

  return { ask, isReady };
};

// One for the whole server, so that everything that uses Gemini shares its pauses.
module.exports = { createGemini, GeminiError, gemini: createGemini() };
