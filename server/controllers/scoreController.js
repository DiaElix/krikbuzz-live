const mongoose = require("mongoose");
const AppError = require("../utils/AppError");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Player = require("../models/Player");
const Simulation = require("../models/Simulation");
const { publicMatch, TEAMS } = require("./matchController");

// These functions only read. The simulator saves a new ball every few seconds, so they
// load just the fields they send, and never the deliveries.
const MATCH_FIELDS = [
  ...["team1", "team2", "format", "venue", "startTime", "status", "tossWinner"],
  ...["tossDecision", "currentInnings", "result", "isSimulated", "deliveryCount"],
];
const EXTRAS = ["wides", "noBalls", "byes", "legByes"];
const INNINGS_FIELDS = [
  ...["inningsNumber", "battingTeam", "bowlingTeam", "runs", "wickets", "overs", "balls"],
  ...["extras", "status", "striker", "nonStriker", "bowler", "freeHit"],
];
const INNINGS_STATUSES = Innings.schema.path("status").enumValues;

// Innings are read exactly as they are stored. A value that is missing or damaged is sent
// as null, which means "not known". The model's defaults would show it as 0 instead.

// A whole number within the limits that the Innings model sets for this field.
const countOf = (field, value) => {
  const { min, max = Infinity } = Innings.schema.path(field).options;
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
};
// 8.3 means 8 overs and 3 balls, so the part after the point is never more than 5.
const oversOf = (value) =>
  typeof value === "number" && /^\d+(\.[0-5])?$/.test(value) ? value : null;
const idOf = (value) => (value instanceof mongoose.Types.ObjectId ? value : null);

const publicInnings = (innings) => ({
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
  status: INNINGS_STATUSES.includes(innings.status) ? innings.status : null,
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
const loadCurrent = async (match, allInnings) => {
  const current = findCurrent(match, allInnings);
  if (!current) return null;

  const [striker, nonStriker, bowler] = ["striker", "nonStriker", "bowler"].map((field) =>
    idOf(current[field])
  );
  const ids = [striker, nonStriker, bowler].filter(Boolean);
  const players =
    ids.length > 0 ? await Player.find({ _id: { $in: ids } }).select("name").lean() : [];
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

// The sequence of the last ball. The simulator adds 1 to deliveryCount in the same
// transaction that saves a ball, and uses the new count as that ball's sequence.
//
// An ordinary match saved before the field existed has no balls. Anything else that is not
// a whole number is damage. It must not become 0, which would mean "no ball yet". So this
// needs the record as it is in the database: Mongoose would turn false into 0.
const lastSequenceOf = ({ deliveryCount, isDemo }) => {
  if (deliveryCount === undefined && !isDemo) return 0;
  if (!Number.isInteger(deliveryCount) || deliveryCount < 0) {
    throw new Error("The match's deliveryCount is damaged"); // the user gets a general 500
  }
  return deliveryCount;
};

// The match that the simulator plays, or played last.
const getDemoMatch = async (req, res) => {
  const simulation = await Simulation.findOne({ _id: "demo" }).select("match").lean();
  // Checked here, because Mongoose would report a damaged ID as the user's mistake.
  const id = idOf(simulation?.match);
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
const getScore = async (req, res) => {
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const stored = await Match.findById(req.params.id)
    .select([...MATCH_FIELDS, "isDemo"])
    .lean();
  if (!stored) throw new AppError(404, "Match not found");
  const lastSequence = lastSequenceOf(stored);
  // From here on it is a normal match again, with defaults for older records.
  const match = await Match.hydrate(stored).populate(TEAMS);

  const allInnings = await Innings.find({ match: match._id })
    .select(INNINGS_FIELDS)
    .sort({ inningsNumber: 1 })
    .lean();
  res.json({
    match: publicMatch(match),
    innings: allInnings.map(publicInnings),
    current: await loadCurrent(match, allInnings),
    lastSequence,
  });
};

module.exports = { getDemoMatch, getScore };
