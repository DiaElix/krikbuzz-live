const AppError = require("../utils/AppError");
const clientAddress = require("../utils/clientAddress");
const requireAuth = require("../middleware/requireAuth");
const { findDemoId } = require("./scoreController");
const { DEMO } = require("../services/balls");
const { factsOf, loadMatchData } = require("../services/facts");
const { answerQuestion } = require("../services/ask");
const { createRateLimit } = require("../services/rateLimit");
const { readLines } = require("../services/commentator");
const { readSummaries } = require("../services/summaries");

const MAX_LENGTH = 200;
const waitFor = createRateLimit({ most: 6, within: 60000 });
// For all fans of this server together, so that chat moderation always has requests left. Those
// who come after that get their answer from the code.
const waitForGemini = createRateLimit({ most: 6, within: 60000 });

const readQuestion = (body) => {
  const question = body?.question;
  const invalid = (message) => new AppError(400, "Validation failed", { question: message });
  if (question === undefined || question === null) throw invalid("question is required");
  if (typeof question !== "string") throw invalid("question must be text");
  const text = question.toWellFormed().replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  if (text === "") throw invalid("question is required");
  if ([...text].length > MAX_LENGTH) throw invalid(`question must be at most ${MAX_LENGTH} characters`);
  return text;
};

// Asking needs no login, like everything else that only reads. Whoever is logged in is counted by
// account, and everyone else by address.
const knowUser = async (req, res, next) => {
  if (req.get("Authorization")) return requireAuth(req, res, next);
  next();
};

const askMatch = async (req, res) => {
  const question = readQuestion(req.body);
  const wait = waitFor(req.user ? `user:${req.user._id}` : `address:${clientAddress(req)}`);
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    res.set("Retry-After", String(seconds));
    throw new AppError(429, `You are asking too fast. Try again in ${seconds} s.`);
  }

  const { id } = req.params;
  const matchId = id === DEMO ? await findDemoId() : id;
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const data = matchId && (await loadMatchData(matchId));
  if (!data) {
    if (id !== DEMO) throw new AppError(404, "Match not found");
    return res.json({ answer: "The demo match has not started yet, so there is no score." });
  }
  const options = { ...req.app.locals.askOptions };
  if (waitForGemini("all") > 0) options.take = async () => false;
  const { answer, source } = await answerQuestion(question, factsOf(data), options);
  res.set("X-Answer-Source", source); // for tests: "ai", "facts" or "refusal"
  res.json({ answer });
};

const orNotFound = (result) => {
  if (!result) throw new AppError(404, "Match not found");
  return result;
};
const listLines = async (req, res) => {
  res.json({ lines: orNotFound(await readLines(req.params.id)) });
};
const listSummaries = async (req, res) => {
  res.json({ summaries: orNotFound(await readSummaries(req.params.id)) });
};

module.exports = { knowUser, askMatch, listLines, listSummaries };
