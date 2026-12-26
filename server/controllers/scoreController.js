const mongoose = require("mongoose");
const AppError = require("../utils/AppError");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Player = require("../models/Player");
const Simulation = require("../models/Simulation");
const { publicMatch, TEAMS } = require("./matchController");

// These functions only read. Those that take a "session" are also used by the live updates
// (realtime/follower.js), which read everything as it was at one moment. The REST API
// gives no session.
//
// The simulator saves a new ball every few seconds, so they load just the fields they
// send, and never all the deliveries or commentary of a match.
const MATCH_FIELDS = [
  ...["team1", "team2", "format", "venue", "startTime", "status", "tossWinner"],
  ...["tossDecision", "currentInnings", "result", "isSimulated", "deliveryCount"],
];
const EXTRAS = ["wides", "noBalls", "byes", "legByes"];
const INNINGS_FIELDS = [
  ...["inningsNumber", "battingTeam", "bowlingTeam", "runs", "wickets", "overs", "balls"],
  ...["extras", "status", "striker", "nonStriker", "bowler", "freeHit"],
];
const DELIVERY_FIELDS = [
  ...["innings", "sequence", "overNumber", "ballNumber", "batter", "nonStriker", "bowler"],
  ...["runs", "extras", "extraType", "isWicket", "wicketType", "dismissedPlayer"],
  "isLegalDelivery",
];
const COMMENTARY_FIELDS = ["sequence", "overNumber", "ballNumber", "eventType", "text"];

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_SEQUENCE = 1000000; // far more balls than any match has

// Records are read exactly as they are stored. A value that is missing or damaged is sent
// as null, which means "not known". The model's defaults would show it as 0 instead.

// A whole number within the limits that the model sets for this field.
const countIn = (Model) => (field, value) => {
  const { min, max = Infinity } = Model.schema.path(field).options;
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
};
const countOf = countIn(Innings);
// One of the values that the model allows for this field.
const choiceIn = (Model) => (field, value) =>
  Model.schema.path(field).enumValues.includes(value) ? value : null;
const flagOf = (value) => (typeof value === "boolean" ? value : null);
// A text that the Commentary model would accept: not blank, and not too long.
const textOf = (value) => {
  const { maxlength } = Commentary.schema.path("text").options;
  const isValid = typeof value === "string" && value.trim() !== "" && value.length <= maxlength;
  return isValid ? value : null;
};
// 8.3 means 8 overs and 3 balls, so the part after the point is never more than 5.
const oversOf = (value) =>
  typeof value === "number" && /^\d+(\.[0-5])?$/.test(value) ? value : null;
const idOf = (value) => (value instanceof mongoose.Types.ObjectId ? value : null);

const publicInnings = (innings) => ({
  inningsId: idOf(innings._id), // the same as in the innings' deliveries
  inningsNumber: countOf("inningsNumber", innings.inningsNumber),
  battingTeam: idOf(innings.battingTeam),
  bowlingTeam: idOf(innings.bowlingTeam),
  runs: countOf("runs", innings.runs),
  wickets: countOf("wickets", innings.wickets),
  overs: oversOf(innings.overs),
  balls: countOf("balls", innings.balls),
  extras: Object.fromEntries(
    EXTRAS.map((kind) => [kind, countOf(`extras.${kind}`, innings.extras?.[kind])])
  ),
  status: choiceIn(Innings)("status", innings.status),
});

const publicDelivery = (ball) => ({
  sequence: ball.sequence, // checked by loadPage
  inningsId: idOf(ball.innings),
  overNumber: countIn(Delivery)("overNumber", ball.overNumber),
  ballNumber: countIn(Delivery)("ballNumber", ball.ballNumber),
  batter: idOf(ball.batter),
  nonStriker: idOf(ball.nonStriker),
  bowler: idOf(ball.bowler),
  runs: countIn(Delivery)("runs", ball.runs),
  extras: countIn(Delivery)("extras", ball.extras),
  extraType: choiceIn(Delivery)("extraType", ball.extraType),
  isWicket: flagOf(ball.isWicket),
  wicketType: choiceIn(Delivery)("wicketType", ball.wicketType),
  dismissedPlayer: idOf(ball.dismissedPlayer),
  isLegalDelivery: flagOf(ball.isLegalDelivery),
});

const publicCommentary = (entry) => ({
  _id: idOf(entry._id),
  sequence: entry.sequence, // checked by loadPage
  overNumber: countIn(Commentary)("overNumber", entry.overNumber),
  ballNumber: countIn(Commentary)("ballNumber", entry.ballNumber),
  eventType: choiceIn(Commentary)("eventType", entry.eventType),
  text: textOf(entry.text),
});

// The runs needed to win, or null. It is not stored, but it is always one more than the
// first innings. That is not true for a Test match, where each team bats twice. If there
// are two first innings, nobody can tell which one is right.
const targetOf = ({ format }, current, allInnings) => {
  const isChase = ["T20", "ODI"].includes(format) && current.inningsNumber === 2;
  const [first, ...others] = allInnings.filter(({ inningsNumber }) => inningsNumber === 1);
  if (!isChase || others.length > 0 || first?.status !== "completed") return null;
  const runs = countOf("runs", first.runs);
  return runs === null ? null : runs + 1;
};

// The innings that the match is in, or was in when it ended. The next innings may have
// started after the match was read, and then the newest innings is the right one. If there
// are two records of that innings, nobody can tell which one is right, so there is none.
const findCurrent = ({ currentInnings }, allInnings) => {
  const numbered = allInnings.filter(
    ({ inningsNumber }) => countOf("inningsNumber", inningsNumber) !== null
  );
  const newest = numbered.at(-1)?.inningsNumber; // they were read in order
  const number = newest > currentInnings ? newest : currentInnings;
  const [current, ...others] = numbered.filter(({ inningsNumber }) => inningsNumber === number);
  return others.length > 0 ? null : current;
};

// Who is playing in the current innings. The bowler is null between overs, and one batter
// is null after the last wicket.
const loadCurrent = async (match, allInnings, session) => {
  const current = findCurrent(match, allInnings);
  if (!current) return null;

  const [striker, nonStriker, bowler] = ["striker", "nonStriker", "bowler"].map((field) =>
    idOf(current[field])
  );
  const ids = [striker, nonStriker, bowler].filter(Boolean);
  const players =
    ids.length > 0
      ? await Player.find({ _id: { $in: ids } }).select("name").session(session).lean()
      : [];
  const names = new Map(players.map(({ _id, name }) => [String(_id), name]));
  const withName = (id) => id && { _id: id, name: names.get(String(id)) ?? null };

  return {
    inningsNumber: current.inningsNumber,
    striker: withName(striker),
    nonStriker: withName(nonStriker),
    bowler: withName(bowler),
    freeHit: current.freeHit === true,
    target: targetOf(match, current, allInnings),
  };
};

// Saved data that is damaged or incomplete. The user gets a general 500, because a page
// with a gap would look complete. "isDamage" tells it from a lost connection, for example.
const damage = (message) => Object.assign(new Error(message), { isDamage: true });
const stopIf = (isWrong, message) => {
  if (isWrong) throw damage(message);
};

// The sequence of the last ball. The simulator adds 1 to deliveryCount in the same
// transaction that saves a ball, and uses the new count as that ball's sequence.
//
// An ordinary match saved before the field existed has no balls. Anything else that is not
// a whole number is damage. It must not become 0, which would mean "no ball yet". So this
// needs the record as it is in the database: Mongoose would turn false into 0.
const lastSequenceOf = ({ deliveryCount, isDemo }) => {
  if (deliveryCount === undefined && !isDemo) return 0;
  if (!Number.isInteger(deliveryCount) || deliveryCount < 0) {
    throw damage("The match's deliveryCount is damaged");
  }
  return deliveryCount;
};

// The ID of the match that the simulator plays, or played last. Null before the first one.
const findDemoId = async () => {
  const simulation = await Simulation.findOne({ _id: "demo" }).select("match").lean();
  // Checked here, because Mongoose would report a damaged ID as the user's mistake.
  return idOf(simulation?.match);
};

const getDemoMatch = async (req, res) => {
  const id = await findDemoId();
  const match =
    id &&
    (await Match.findOne({ _id: id, isDemo: true })
      .select(MATCH_FIELDS)
      .populate(TEAMS));
  if (!match) throw new AppError(404, "There is no demo match");
  res.json({ match: publicMatch(match) });
};

// The match must be read before its innings. If a ball is saved in between, the score is
// newer than lastSequence, and the next request puts that right. The other way round, an
// old score would come with a new lastSequence, and nobody would know to ask again.
//
// In a session, everything belongs to the same moment, so this cannot happen.
const loadScore = async (id, session) => {
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const stored = await Match.findById(id)
    .select([...MATCH_FIELDS, "isDemo"])
    .session(session)
    .lean();
  if (!stored) throw new AppError(404, "Match not found");
  const lastSequence = lastSequenceOf(stored);
  // From here on it is a normal match again, with defaults for older records.
  const match = Match.hydrate(stored);
  if (session) {
    // MongoDB does not support parallel steps in one transaction.
    for (const path of TEAMS.path.split(" ")) {
      await match.populate({ ...TEAMS, path, options: { session } });
    }
  } else {
    await match.populate(TEAMS);
  }

  const allInnings = await Innings.find({ match: match._id })
    .select(INNINGS_FIELDS)
    .sort({ inningsNumber: 1 })
    .session(session)
    .lean();
  return {
    match: publicMatch(match),
    innings: allInnings.map(publicInnings),
    current: await loadCurrent(match, allInnings, session),
    lastSequence,
  };
};

const getScore = async (req, res) => {
  res.json(await loadScore(req.params.id));
};

// ---- Pages of deliveries and commentary ----

// Reads ?limit= and the cursors that an endpoint has, or throws a 400 naming each bad one.
// "cursors" gives the lowest number allowed for each. A cursor that was not sent stays
// undefined.
const readPageQuery = (query, cursors) => {
  const errors = {};
  // A repeated parameter arrives as a list, and is refused.
  const wholeNumber = (field, min, max) => {
    const value = query[field];
    const isWhole = typeof value === "string" && /^\d+$/.test(value);
    if (isWhole && Number(value) >= min && Number(value) <= max) return Number(value);
    errors[field] = `${field} must be a whole number from ${min} to ${max}`;
  };
  const page = { limit: DEFAULT_LIMIT };
  if (query.limit !== undefined) page.limit = wholeNumber("limit", 1, MAX_LIMIT);
  for (const [field, min] of Object.entries(cursors)) {
    if (query[field] !== undefined) page[field] = wholeNumber(field, min, MAX_SEQUENCE);
  }
  if (page.after !== undefined && page.before !== undefined) {
    errors.before = "before cannot be used together with after";
  }
  if (Object.keys(errors).length > 0) throw new AppError(400, "Validation failed", errors);
  return page;
};

// What a page needs to know about its match.
const findCount = (id, session) =>
  Match.findById(id).select(["deliveryCount", "isDemo"]).session(session).lean();
const loadCount = async (id, session) => {
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const stored = await findCount(id, session);
  if (!stored) throw new AppError(404, "Match not found");
  return { _id: stored._id, isDemo: stored.isDemo, last: lastSequenceOf(stored) };
};

// Loads what belongs to the balls numbered "from" to "to". The match's count was read
// first, so all of these were saved already, and none may be missing. "perBall" is the
// most records that one ball can have, which also limits how much is ever loaded.
//
// On the last page, the search has no upper end. So it also finds records after the last
// ball. Either a ball was saved since the count was read, or the count is wrong.
const loadPage = async (Model, match, { from, to }, perBall, fields, session) => {
  const most = Math.max(to - from + 1, 0) * perBall;
  const found = await Model.find({
    match: match._id,
    sequence: to < match.last ? { $gte: from, $lte: to } : { $gte: from },
  })
    .select(fields)
    .sort({ sequence: 1, _id: 1 })
    .limit(most + 1)
    .session(session)
    .lean();
  const isDamaged = found.some(({ sequence }) => !Number.isInteger(sequence));
  stopIf(isDamaged, "A saved sequence is not a whole number");

  const page = found.filter(({ sequence }) => sequence <= to);
  const counts = new Map(); // how many records each ball has
  for (const { sequence } of page) counts.set(sequence, (counts.get(sequence) ?? 0) + 1);
  const isTooMany = [...counts.values()].some((count) => count > perBall);
  stopIf(isTooMany, "A ball has too many records");
  if (found.length > page.length) {
    const now = await findCount(match._id, session);
    const isNewBall = now && found.at(-1).sequence <= lastSequenceOf(now);
    stopIf(!isNewBall, "There are records after the last ball");
  }
  // Records from before balls were numbered cannot be found by number.
  if (match.last === 0) {
    const all = await Model.countDocuments({ match: match._id }).session(session);
    stopIf(all !== page.length, "A match without balls has other records");
  }
  return page;
};

const stopIfMissing = (page, { from, to }) => {
  const saved = new Set(page.map(({ sequence }) => sequence));
  for (let sequence = from; sequence <= to; sequence++) {
    stopIf(!saved.has(sequence), "The records of a ball are missing");
  }
};

// The balls numbered "from" to "to", or an error if any of them is missing or repeated.
const loadDeliveries = async (match, range, session) => {
  const fields = ["-_id", ...DELIVERY_FIELDS];
  const deliveries = await loadPage(Delivery, match, range, 1, fields, session);
  // loadPage allows one record for each ball, so no ball is missing and none is there twice.
  stopIfMissing(deliveries, range);
  return deliveries.map(publicDelivery);
};

// The balls after ?after=, oldest first. Send "nextAfter" as "after" to go on.
const getDeliveries = async (req, res) => {
  const { limit, after = 0 } = readPageQuery(req.query, { after: 0 });
  const match = await loadCount(req.params.id);
  const start = Math.min(after, match.last);
  const range = { from: start + 1, to: Math.min(start + limit, match.last) };
  res.json({
    deliveries: await loadDeliveries(match, range),
    limit,
    lastSequence: match.last,
    nextAfter: range.to,
    hasMore: range.to < match.last,
  });
};

// The simulator saves one text for each ball, and one more when an innings ends.
const MAX_TEXTS = 4;
// The texts about a whole innings or match. They do not say what happened on the ball.
const SUMMARIES = ["inningsBreak", "matchResult"];

// Whether an entry really says what happened on its ball. One with a damaged type does not
// count, because it could be a summary.
const isBallText = ({ eventType, text }) =>
  textOf(text) !== null &&
  choiceIn(Commentary)("eventType", eventType) !== null &&
  !SUMMARIES.includes(eventType);

// The texts of the balls numbered "from" to "to", or an error if a ball has none.
const loadCommentary = async (match, range, session) => {
  const { from, to } = range;
  const fields = COMMENTARY_FIELDS;
  const commentary = await loadPage(Commentary, match, range, MAX_TEXTS, fields, session);
  // Every ball needs a good text of its own. Then other entries may be damaged, and their
  // damaged values are sent as null. Only the simulator always writes about the toss.
  const ballTexts = commentary.filter(isBallText);
  stopIfMissing(ballTexts, { from: Math.max(from, match.isDemo ? 0 : 1), to });
  const texts = commentary
    .filter(({ text }) => textOf(text) !== null)
    .map(({ sequence, eventType, text }) => JSON.stringify([sequence, eventType, text]));
  stopIf(new Set(texts).size !== texts.length, "A text was saved twice");
  return commentary.map(publicCommentary);
};

// "limit" counts balls and not texts, so the texts of one ball always stay together. The
// text about the toss has the number 0, and counts as one more ball.
const commentaryRange = ({ limit, after, before }, last) => {
  if (after !== undefined) {
    const start = Math.min(after, last);
    return { from: start + 1, to: Math.min(start + limit, last) };
  }
  const to = before === undefined ? last : Math.min(before - 1, last);
  return { from: Math.max(to - limit + 1, 0), to };
};

// The newest commentary, or what comes before ?before= or after ?after=. Each page is in
// the order in which it was written.
const getCommentary = async (req, res) => {
  const query = readPageQuery(req.query, { after: 0, before: 1 });
  const match = await loadCount(req.params.id);
  const range = commentaryRange(query, match.last);
  res.json({
    commentary: await loadCommentary(match, range),
    limit: query.limit,
    lastSequence: match.last,
    nextAfter: range.to,
    nextBefore: range.from > 0 ? range.from : null,
  });
};

module.exports = {
  findDemoId,
  getDemoMatch,
  getScore,
  getDeliveries,
  getCommentary,
  // For the live updates:
  loadCount,
  loadScore,
  loadDeliveries,
  loadCommentary,
  damage,
  MAX_SEQUENCE,
};
