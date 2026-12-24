const AppError = require("../utils/AppError");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const { inTransaction, claimTeams } = require("../utils/transaction");

const STATUSES = Match.schema.path("status").enumValues;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_PAGE = 10000;

// Replaces the two team IDs with these details. Gives null for a deleted team.
const TEAMS = { path: "team1 team2", select: "name shortName logo" };

const teamSummary = (team) =>
  team && {
    _id: team._id,
    name: team.name,
    shortName: team.shortName,
    logo: team.logo,
  };

// Fields are listed one by one, so a new field in the model stays private until
// it is added here.
const publicMatch = (match) => ({
  _id: match._id,
  team1: teamSummary(match.team1),
  team2: teamSummary(match.team2),
  format: match.format,
  venue: match.venue,
  startTime: match.startTime,
  status: match.status,
  tossWinner: match.tossWinner,
  tossDecision: match.tossDecision,
  currentInnings: match.currentInnings,
  result: match.result,
  isSimulated: match.isSimulated,
});

// What ?isSimulated= and ?isDemo= look for. Matches saved before a field existed do not
// have it, and MongoDB knows nothing of the model's defaults. So a match without
// isSimulated must be found as simulated, which is also how it is shown, and a match
// without isDemo as not a demo.
const FLAGS = {
  isSimulated: { true: { $ne: false }, false: false },
  isDemo: { true: true, false: { $ne: true } },
};

// Reads the filters, ?page= and ?limit=, or throws a 400 naming each bad one.
const readListQuery = ({ status, page = "1", limit = String(DEFAULT_LIMIT), ...others }) => {
  const errors = {};
  const filter = {};
  if (status !== undefined && !STATUSES.includes(status)) {
    errors.status = `status must be one of: ${STATUSES.join(", ")}`;
  }
  if (status !== undefined) filter.status = status;
  for (const [field, meanings] of Object.entries(FLAGS)) {
    const value = others[field];
    if (value === undefined) continue;
    if (["true", "false"].includes(value)) filter[field] = meanings[value];
    else errors[field] = `${field} must be true or false`;
  }

  // A repeated parameter arrives as a list. It is read as "1,2" and refused.
  const wholeNumber = (field, value, max) => {
    const number = /^\d+$/.test(value) ? Number(value) : 0;
    if (number < 1 || number > max) {
      errors[field] = `${field} must be a whole number from 1 to ${max}`;
    }
    return number;
  };
  const query = {
    filter,
    page: wholeNumber("page", page, MAX_PAGE),
    limit: wholeNumber("limit", limit, MAX_LIMIT),
  };

  if (Object.keys(errors).length > 0) {
    throw new AppError(400, "Validation failed", errors);
  }
  return query;
};

const listMatches = async (req, res) => {
  const { filter, page, limit } = readListQuery(req.query);

  // Upcoming matches start with the soonest, everything else with the newest.
  // Sorting by _id as well keeps pages stable when start times are equal.
  const order = filter.status === "upcoming" ? 1 : -1;
  const [matches, total] = await Promise.all([
    Match.find(filter)
      .sort({ startTime: order, _id: order })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate(TEAMS),
    Match.countDocuments(filter),
  ]);
  res.json({ matches: matches.map(publicMatch), page, limit, total });
};

const getMatch = async (req, res) => {
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const match = await Match.findById(req.params.id).populate(TEAMS);
  if (!match) throw new AppError(404, "Match not found");
  res.json({ match: publicMatch(match) });
};

// The only fields an admin can send.
const EDITABLE = ["team1", "team2", "format", "venue", "startTime"];
const SIMULATOR_ONLY = [
  "status",
  "tossWinner",
  "tossDecision",
  "currentInnings",
  "result",
  "isSimulated",
];

const TEAM_ID = /^[0-9a-f]{24}$/i; // the text form of a MongoDB ObjectId

// For example 2027-01-15T14:00:00+05:30, or ending in Z for UTC. Without a time
// zone, the meaning would depend on where the server runs.
const DATE_TIME = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/;

const startTimeProblem = (text) => {
  const [, day] = DATE_TIME.exec(text) ?? [];
  const time = Date.parse(text);
  // JavaScript reads 30 February as 2 March, so check that the day stays the same.
  if (!day || Number.isNaN(time) || !new Date(day).toISOString().startsWith(day)) {
    return "startTime must be a real date and time with a time zone";
  }
  return time > Date.now() ? undefined : "startTime must be in the future";
};

const fieldProblem = (field, value) => {
  if (typeof value !== "string") return `${field} must be text`;
  if (field === "startTime") return startTimeProblem(value);
  if (field.startsWith("team") && !TEAM_ID.test(value)) return `${field} must be a valid ID`;
  return undefined; // the model checks format and venue
};

// Returns the submitted fields, or throws a 400 that never repeats a value.
const readMatchFields = (body) => {
  const sent = Object.keys(body ?? {}); // body is undefined if none was sent
  const errors = {};
  for (const field of SIMULATOR_ONLY) {
    if (sent.includes(field)) errors[field] = `${field} is set by the match simulator`;
  }
  for (const field of EDITABLE) {
    const problem = sent.includes(field) && fieldProblem(field, body[field]);
    if (problem) errors[field] = problem;
  }
  if (Object.keys(errors).length > 0) {
    throw new AppError(400, "Validation failed", errors);
  }
  if (sent.length === 0 || sent.some((field) => !EDITABLE.includes(field))) {
    throw new AppError(400, `Send only these fields: ${EDITABLE.join(", ")}`);
  }
  return body;
};

// Saves a new or changed match inside a transaction, and loads its team details.
// Both teams are always claimed, even one that did not change, so neither can be
// deleted meanwhile. The match uses the session it was given, in every step.
const saveWithTeams = async (match, session) => {
  const missing = await claimTeams([match.team1, match.team2], session);
  if (missing.length > 0) {
    const isMissing = (field) => missing.some((id) => id.equals(match[field]));
    const fields = ["team1", "team2"].filter(isMissing);
    const errors = Object.fromEntries(fields.map((field) => [field, "Team not found"]));
    throw new AppError(400, "Validation failed", errors);
  }
  await match.save({ session }); // the model refuses a team playing itself
  // One lookup at a time, because a transaction cannot run steps in parallel.
  return match.populate({ ...TEAMS, ordered: true });
};

const createMatch = async (req, res) => {
  const fields = readMatchFields(req.body);
  const match = await inTransaction((session) => saveWithTeams(new Match(fields), session));
  res.status(201).json({ match: publicMatch(match) });
};

// Records saved before "status" existed count as upcoming, by the model's default.
const findUpcoming = async (id, session) => {
  const match = await Match.findById(id).session(session);
  if (!match) throw new AppError(404, "Match not found");
  if (match.status !== "upcoming") {
    throw new AppError(409, "Only upcoming matches can be changed or deleted");
  }
  return match;
};

// If the match changes meanwhile, for example because it goes live, MongoDB makes
// this start again, and the new status is checked.
const updateMatch = async (req, res) => {
  const fields = readMatchFields(req.body);
  const match = await inTransaction(async (session) => {
    const found = await findUpcoming(req.params.id, session);
    found.set(fields);
    return saveWithTeams(found, session);
  });
  res.json({ match: publicMatch(match) });
};

// Deletes only an upcoming match that has no scoring data. Scoring data is never
// deleted.
//
// RULE FOR THE SIMULATOR: every transaction that adds an innings, delivery or
// commentary must also write to the match itself, for example its status. MongoDB
// notices two transactions getting in each other's way only if both write to the
// same record. Without that write, scoring data added after the checks below would
// be left without its match.
const deleteMatch = async (req, res) => {
  await inTransaction(async (session) => {
    const { _id } = await findUpcoming(req.params.id, session);
    for (const Model of [Innings, Delivery, Commentary]) {
      if (await Model.exists({ match: _id }).session(session)) {
        throw new AppError(409, "This match has scoring data, so it cannot be deleted");
      }
    }
    await Match.deleteOne({ _id }).session(session);
  });
  res.status(204).end(); // only after the change has been saved
};

module.exports = {
  listMatches,
  getMatch,
  createMatch,
  updateMatch,
  deleteMatch,
  publicMatch,
  TEAMS,
};
