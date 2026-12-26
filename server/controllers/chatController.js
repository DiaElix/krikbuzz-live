const AppError = require("../utils/AppError");
const shownName = require("../utils/shownName");
const Match = require("../models/Match");
const { DEMO, readSince } = require("../services/balls");
const { roomOf, saveMessage, readMessages } = require("../services/chat");
const { createRateLimit } = require("../services/rateLimit");
const { moderate } = require("../services/moderation");

const MAX_LENGTH = 280;
const LIMIT = { most: 5, within: 10000 };
const waitFor = createRateLimit(LIMIT);

const invalid = (text) => new AppError(400, "Validation failed", { text });

// Returns the text as it will be shown: on one line, and without characters that are invisible
// or turn the direction of the writing around. The page shows it as plain text, so HTML needs
// no change here.
const readText = (body) => {
  const text = body?.text;
  if (text === undefined || text === null) throw invalid("text is required");
  if (typeof text !== "string") throw invalid("text must be text");
  const clean = text
    .toWellFormed()
    .normalize("NFC")
    .replace(/[\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .replace(/(\p{M}{4})\p{M}+/gu, "$1") // piles of accents that cover other lines
    .trim();
  // Something must be left to see. The last one is an empty Braille character.
  if (!/[^\s\p{DI}\p{M}\p{Cf}\u2800]/u.test(clean)) throw invalid("text is required");
  if ([...clean].length > MAX_LENGTH) {
    throw invalid(`text must be at most ${MAX_LENGTH} characters`);
  }
  return clean;
};

const findMatch = async (id) => {
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const match = await Match.findById(id).select("isDemo").lean();
  if (!match) throw new AppError(404, "Match not found");
  return match;
};

const postMessage = async (req, res) => {
  const text = readText(req.body);
  const match = await findMatch(req.params.id);

  // Before the text is judged, so that abusive messages count too.
  const wait = waitFor(String(req.user._id));
  if (wait > 0) {
    const seconds = Math.ceil(wait / 1000);
    res.set("Retry-After", String(seconds));
    throw new AppError(429, `You are sending messages too fast. Try again in ${seconds} s.`);
  }
  const isAbusive = await (req.app.locals.moderate ?? moderate)(text);
  if (isAbusive) throw new AppError(422, "Your message was not sent. Please keep the chat friendly.");

  const values = { match: match._id, user: req.user._id, name: shownName(req.user.name), text };
  const message = await saveMessage(roomOf(match), values, (saved) => {
    // Without the simulator there is no live connection. The page then asks for new messages.
    const { live } = req.app.locals;
    const update = { type: "chat", matchId: saved.matchId, message: saved };
    if (match.isDemo) live?.publish(DEMO, update);
    live?.publish(saved.matchId, update);
  });
  res.status(201).json({ message });
};

// Everyone may read. Without ?since= these are the latest messages, and with it those after
// that seq. If "hasMore" is true, there are more after the last one.
const listMessages = async (req, res) => {
  const { since } = req.query;
  const after = since === undefined ? undefined : readSince(since);
  if (after === null) {
    const message = "since must be a whole number, 0 or more";
    throw new AppError(400, "Validation failed", { since: message });
  }
  const match = await findMatch(req.params.id);
  res.json(await readMessages(roomOf(match), after));
};

module.exports = { postMessage, listMessages };
