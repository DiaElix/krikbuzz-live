const AppError = require("../utils/AppError");
const Match = require("../models/Match");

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

// Reads ?status=, ?page= and ?limit=, or throws a 400 naming each bad one.
const readListQuery = ({ status, page = "1", limit = String(DEFAULT_LIMIT) }) => {
  const errors = {};
  if (status !== undefined && !STATUSES.includes(status)) {
    errors.status = `status must be one of: ${STATUSES.join(", ")}`;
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
    filter: status === undefined ? {} : { status },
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

module.exports = { listMatches, getMatch };
