const { isDeepStrictEqual } = require("node:util");
const mongoose = require("mongoose");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");
const { inTransaction, claimTeams } = require("../utils/transaction");
const { DEMO_TEAMS, PREVIOUS, VENUE, bowlersOf } = require("./demoData");
const { startInnings, startOver, playBall, oversFrom } = require("./scoring");
const { randomBall, randomBowler } = require("./randomBall");
const text = require("./commentary");

// A turn normally starts this long after the one before it. If a turn was slow, the next
// one still waits at least MIN_GAP after its work, so balls never come in a burst.
//
// This is a pace to aim for, not a promise. The schedule is saved just before the commit,
// so a slow commit shortens the next gap, and slow work makes the gap longer.
const TURN_EVERY = 2200; // milliseconds, from start to start. Viewers must get a ball every 3 s.
const MIN_GAP = 1000; // milliseconds, from the end of the work to the next start

// A match that began before the names were changed keeps its venue.
const VENUES = [VENUE, ...PREVIOUS.map(({ venue }) => venue)];

// Something is missing or wrong in the database, so trying again will not help. A person
// must look at it. Nothing is repaired and no match is abandoned.
class SimulatorError extends Error {
  name = "SimulatorError";
}
const stopIf = (isWrong, message) => {
  if (isWrong) throw new SimulatorError(message);
};

const NAMES = new Map(
  DEMO_TEAMS.flatMap(({ players }) => players.map(({ _id, name }) => [_id, name]))
);
const nameOf = (id) => NAMES.get(id);

const teamOf = (id) => {
  const team = DEMO_TEAMS.find(({ record }) => record._id === String(id));
  stopIf(!team, "The match has a team that is not a demo team");
  return team;
};
const otherTeam = (team) => DEMO_TEAMS.find((other) => other !== team);

// The engine uses text for IDs. A missing ID stays missing, so that it is noticed.
const textId = (id) => (id === null || id === undefined ? id : String(id));
const textIds = (list) => (Array.isArray(list) ? list.map(textId) : null);

// ---- Winning the turn ----

// A damaged record might never be due, and the simulator would wait for ever.
const checkSimulation = (simulation) => {
  stopIf(!simulation, "There is no simulation record. Run: npm run prepare-simulator");
  const { nextBallAt, turn, match } = simulation;
  const isDate = nextBallAt instanceof Date && !Number.isNaN(nextBallAt.getTime());
  const isMatch = match === null || match instanceof mongoose.Types.ObjectId;
  stopIf(!isDate, "The simulation record is damaged: nextBallAt is not a date");
  stopIf(!Number.isInteger(turn) || turn < 0, "The simulation record is damaged: turn is wrong");
  stopIf(!isMatch, "The simulation record is damaged: match is not an ID");
};

// Changing the simulation record keeps every other simulator out until this transaction
// ends. Returns null if no ball is due yet. The filter also asks for a number in "turn",
// because $inc would quietly replace a missing one.
const claimTurn = async (startedAt, session) => {
  const claimed = await Simulation.findOneAndUpdate(
    { _id: "demo", nextBallAt: { $lte: new Date(startedAt) }, turn: { $gte: 0 } },
    { $inc: { turn: 1 } },
    { session, returnDocument: "after" }
  ).lean();
  checkSimulation(claimed ?? (await Simulation.findOne({ _id: "demo" }).session(session).lean()));
  return claimed;
};

// ---- Finding or starting the match ----

const newInnings = (match, inningsNumber, batting, bowling) => {
  const [striker, nonStriker] = batting.record.players;
  return new Innings({
    match: match._id,
    inningsNumber,
    battingTeam: batting.record._id,
    bowlingTeam: bowling.record._id,
    battingOrder: batting.record.players,
    bowlers: bowlersOf(bowling),
    striker,
    nonStriker,
  });
};

// Checks what startMatch saved. It needs the record as it is in the database: Mongoose
// fills in missing fields when it loads a match, and would later save them.
const checkMatchFields = (match) => {
  const teamIds = DEMO_TEAMS.map(({ record }) => record._id);
  const { startTime } = match;
  const isRight = {
    team1: textId(match.team1) === teamIds[0],
    team2: textId(match.team2) === teamIds[1],
    format: match.format === "T20",
    venue: VENUES.includes(match.venue),
    startTime: startTime instanceof Date && !Number.isNaN(startTime.getTime()),
    tossWinner: teamIds.includes(textId(match.tossWinner)),
    tossDecision: ["bat", "bowl"].includes(match.tossDecision),
    isSimulated: match.isSimulated === true,
    seqOffset: Number.isInteger(match.seqOffset) && match.seqOffset >= 0,
    // A finished match's result is compared with its scores in checkFinished.
    result: match.status === "live" ? match.result === "" : typeof match.result === "string",
  };
  const wrong = Object.keys(isRight).filter((field) => !isRight[field]);
  stopIf(wrong.length > 0, `The demo match is damaged: ${wrong.join(", ")}`);
};

// Adds the coming ball to the live match's count. This is also the write to the match
// that deleteMatch relies on. Returns null if a new match must be started: before the
// first match, after a finished one, and if somebody deleted the match.
const continueMatch = async (matchId, session) => {
  if (!matchId) return null;
  const match = await Match.findOneAndUpdate(
    { _id: matchId, isDemo: true, status: "live", deliveryCount: { $gte: 1 } },
    { $inc: { deliveryCount: 1 } },
    { session, returnDocument: "after" }
  ).lean();
  if (match) {
    checkMatchFields(match);
    return match;
  }

  const old = await Match.findById(matchId).session(session).lean();
  if (!old) return null;
  stopIf(old.isDemo !== true, "The simulation record points to a match that is not a demo");
  stopIf(old.status === "live", "The scores are damaged: the match's deliveryCount is wrong");
  stopIf(old.status !== "completed", "The demo match is neither live nor completed");
  checkMatchFields(old);
  await checkFinished(old, session);
  return null;
};

const startMatch = async ({ turn }, startedAt, random, session) => {
  // Possible if somebody changed the simulation record, or lost it and made a new one.
  const live = await Match.findOne({ isDemo: true, status: "live" })
    .select("_id")
    .session(session)
    .lean();
  stopIf(live, "Another demo match is still live, so a new one cannot be started");

  const missing = await claimTeams(DEMO_TEAMS.map(({ record }) => record._id), session);
  stopIf(missing.length > 0, "A demo team is missing. Run: npm run prepare-simulator");
  const players = await Player.countDocuments({ _id: { $in: [...NAMES.keys()] } }).session(session);
  stopIf(players !== NAMES.size, "A demo player is missing. Run: npm run prepare-simulator");

  const winner = DEMO_TEAMS[random() < 0.5 ? 0 : 1];
  const decision = random() < 0.5 ? "bat" : "bowl";
  const match = new Match({
    team1: DEMO_TEAMS[0].record._id,
    team2: DEMO_TEAMS[1].record._id,
    format: "T20",
    venue: VENUE,
    startTime: new Date(startedAt),
    status: "live",
    tossWinner: winner.record._id,
    tossDecision: decision,
    currentInnings: 1,
    isSimulated: true,
    isDemo: true,
    deliveryCount: 1, // the ball that this turn plays
    // Every turn that was saved played one ball, so "turn" counts the balls of all matches.
    seqOffset: turn - 1,
  });
  await match.save({ session });

  const batting = decision === "bat" ? winner : otherTeam(winner);
  const innings = newInnings(match, 1, batting, otherTeam(batting));
  await new Commentary({
    match: match._id,
    innings: innings._id,
    sequence: 0,
    overNumber: 0,
    text: text.tossText(winner.record.name, decision),
  }).save({ session });
  return { match, innings, state: stateAtStart(innings, null) };
};

// ---- Working out the score again ----

// The part of the engine's state that is saved in the innings.
const inningsFields = (state) => ({
  runs: state.runs,
  wickets: state.wickets,
  overs: oversFrom(state.balls),
  balls: state.balls,
  extras: { ...state.extras },
  status: state.status,
  striker: state.striker,
  nonStriker: state.nonStriker,
  bowler: state.bowler,
  freeHit: state.freeHit,
});

const savedFields = (innings) => {
  const fields = Object.keys(inningsFields(stateAtStart(innings, null)));
  const saved = Object.fromEntries(fields.map((field) => [field, innings[field]]));
  for (const field of ["striker", "nonStriker", "bowler"]) saved[field] = textId(saved[field]);
  return saved;
};

const stateAtStart = (innings, target) =>
  startInnings({
    battingOrder: innings.battingOrder.map(String),
    bowlers: innings.bowlers.map(String),
    target,
  });

// Only these are compared. All deliveries are checked again for every ball.
const BALL_FIELDS = ["runs", "extras", "extraType", "wicketType", "dismissedPlayer"];
const PLACE_FIELDS = ["overNumber", "ballNumber", "batter", "nonStriker", "bowler"];
const FLAG_FIELDS = ["isWicket", "isLegalDelivery"];
const REPLAY_FIELDS = [...PLACE_FIELDS, ...BALL_FIELDS, ...FLAG_FIELDS];
const PLAYER_FIELDS = ["batter", "nonStriker", "bowler", "dismissedPlayer"];

// Plays the saved deliveries again with the scoring engine. Every field that was saved
// must come out the same.
const replay = (state, deliveries, firstSequence) => {
  deliveries.forEach((saved, index) => {
    const label = `delivery ${firstSequence + index}`;
    stopIf(saved.sequence !== firstSequence + index, `The scores are damaged: ${label} is missing`);
    const expected = Object.fromEntries(
      REPLAY_FIELDS.map((field) => [
        field,
        PLAYER_FIELDS.includes(field) ? textId(saved[field]) : saved[field],
      ])
    );
    let played;
    try {
      const ready = state.bowler === null ? startOver(state, expected.bowler) : state;
      const ball = Object.fromEntries(BALL_FIELDS.map((field) => [field, expected[field]]));
      played = playBall(ready, ball);
    } catch (error) {
      throw new SimulatorError(`The scores are damaged: ${label} is impossible`, { cause: error });
    }
    const isSame = isDeepStrictEqual(played.delivery, expected);
    stopIf(!isSame, `The scores are damaged: ${label} differs`);
    state = played.state;
  });
  return state;
};

// ---- Loading the deliveries ----

// The full records of a match. Reading them for every ball is a lot of traffic, so this is
// done only if loadShort cannot help.
const loadFull = (match, allInnings, session) =>
  Delivery.find({ match })
    .select(["innings", "sequence", ...REPLAY_FIELDS])
    .sort({ sequence: 1 })
    .session(session)
    .lean();

// The same deliveries as one short text, which MongoDB makes. For each ball it holds the
// sequence, ":", one character for each other field, and ",". For example:
//   12:1510M01GYYYFT,
//
// Each character stands for exactly one value of one type. Anything else becomes "!", which
// is never accepted: a missing field, 1 stored as a decimal type, or an unknown player. So
// damage cannot look like a correct ball.
const CHARACTERS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const NUMBER_FIELDS = ["overNumber", "ballNumber", "runs", "extras"]; // 0 to 35
const CHOICE_FIELDS = ["innings", ...PLAYER_FIELDS, "extraType", "wicketType"];
const SHORT_BALL = /^([1-9]\d{0,5}):([0-9A-Z]{4})([0-9A-Z]{7})([TF]{2})$/;
const EXTRA_TYPES = ["wide", "noBall", "bye", "legBye"];
const WICKET_TYPES = ["bowled", "caught", "lbw", "stumped", "hitWicket", "runOut"];

// Every value that CHOICE_FIELDS may have. A value's place here is its character. There may
// be 36, and 35 are in use in the second innings. With more, its balls would all need the
// full records: still correct, but with much more traffic. A test fails if that happens.
const choicesFor = (allInnings) => [
  ...[...NAMES.keys()].map((id) => new mongoose.Types.ObjectId(id)),
  ...allInnings.map(({ _id }) => _id),
  ...EXTRA_TYPES,
  ...WICKET_TYPES,
  null,
];

// The parts of MongoDB's instructions. "$$this" is the field's value.
const isType = (...types) => ({ $in: [{ $type: "$$this" }, types] });
const joined = (fields, character) => ({
  $reduce: {
    input: fields.map((field) => `$${field}`),
    initialValue: "",
    in: { $concat: ["$$value", character] },
  },
});
const numberCharacter = {
  $cond: [
    { $and: [isType("int"), { $gte: ["$$this", 0] }, { $lt: ["$$this", CHARACTERS.length] }] },
    { $substrCP: [CHARACTERS, "$$this", 1] },
    "!",
  ],
};
// The type is checked first, because MongoDB also finds a text of another type.
const choiceCharacter = {
  $let: {
    vars: {
      place: {
        $cond: [
          isType("objectId", "string", "null"),
          { $indexOfArray: ["$$choices", "$$this"] },
          -1,
        ],
      },
    },
    in: { $cond: [{ $gte: ["$$place", 0] }, { $substrCP: [CHARACTERS, "$$place", 1] }, "!"] },
  },
};
const flagCharacter = {
  $switch: {
    branches: [
      { case: { $eq: ["$$this", true] }, then: "T" },
      { case: { $eq: ["$$this", false] }, then: "F" },
    ],
    default: "!",
  },
};
const shortBall = {
  $concat: [
    { $cond: [{ $eq: [{ $type: "$sequence" }, "int"] }, { $toString: "$sequence" }, "!"] },
    ":",
    // Inside a list, a missing field would look like null.
    {
      $cond: [
        { $in: ["missing", CHOICE_FIELDS.map((field) => ({ $type: `$${field}` }))] },
        "!",
        "",
      ],
    },
    joined(NUMBER_FIELDS, numberCharacter),
    joined(CHOICE_FIELDS, choiceCharacter),
    joined(FLAG_FIELDS, flagCharacter),
    ",",
  ],
};

// Returns the deliveries as loadFull would, or null if any character is not right.
const readShort = (text, choices) => {
  if (typeof text !== "string" || !text.endsWith(",")) return null;
  const deliveries = [];
  for (const short of text.slice(0, -1).split(",")) {
    const parts = SHORT_BALL.exec(short);
    if (!parts) return null;
    const [, sequence, numbers, places, flags] = parts;
    const ball = { sequence: Number(sequence) };
    NUMBER_FIELDS.forEach((field, i) => (ball[field] = CHARACTERS.indexOf(numbers[i])));
    for (const [i, field] of CHOICE_FIELDS.entries()) {
      const place = CHARACTERS.indexOf(places[i]);
      if (place >= choices.length) return null;
      ball[field] = choices[place];
    }
    FLAG_FIELDS.forEach((field, i) => (ball[field] = flags[i] === "T"));
    deliveries.push(ball);
  }
  return deliveries;
};

// Returns null if the full records are needed.
//
// $literal, because a damaged innings ID such as "$innings" would otherwise be an instruction
// that fits every ball. The simple collation compares texts exactly, whatever the collection's
// own rules are, so that "Wide" is never taken for "wide".
const loadShort = async (match, allInnings, session) => {
  const choices = choicesFor(allInnings);
  if (choices.length > CHARACTERS.length) return null;
  const [found] = await Delivery.aggregate([
    { $match: { match } },
    { $sort: { sequence: 1 } },
    {
      $project: {
        _id: 0,
        ball: { $let: { vars: { choices: { $literal: choices } }, in: shortBall } },
      },
    },
    { $group: { _id: null, balls: { $push: "$ball" } } },
    {
      $project: {
        _id: 0,
        text: {
          $reduce: { input: "$balls", initialValue: "", in: { $concat: ["$$value", "$$this"] } },
        },
      },
    },
  ])
    .collation({ locale: "simple" })
    .session(session);
  return readShort(found?.text, choices);
};

// ---- Checking the scores ----

// Works out the scores of a match from its deliveries, and stops if anything disagrees
// with what was saved. "ballsSaved" is how many deliveries there must be, and
// "inningsOver" is how many innings must be over. The first innings is checked during the
// second too, because its score is the target. Records are read with lean(), as Mongoose
// would otherwise fill in missing fields and hide the damage. Returns null if "load" does.
const checkWith = async (load, { _id, currentInnings }, ballsSaved, inningsOver, session) => {
  const allInnings = await Innings.find({ match: _id })
    .sort({ inningsNumber: 1 })
    .session(session)
    .lean();
  const numbers = allInnings.map(({ inningsNumber }) => inningsNumber);
  const isExpected = [[1], [1, 2]].some(
    (expected) => expected.length === currentInnings && isDeepStrictEqual(numbers, expected)
  );
  stopIf(!isExpected, "The scores are damaged: the match has the wrong innings");
  const deliveries = await load(_id, allInnings, session);
  if (!deliveries) return null;

  let state;
  let sequence = 1;
  let previous = null;
  for (const innings of allInnings) {
    const { inningsNumber, battingTeam, bowlingTeam, battingOrder, bowlers } = innings;
    const batting = teamOf(battingTeam);
    const bowling = otherTeam(batting);
    const isRightTeam =
      textId(bowlingTeam) === bowling.record._id &&
      (!previous || textId(previous.bowlingTeam) === batting.record._id) &&
      isDeepStrictEqual(textIds(battingOrder), batting.record.players) &&
      isDeepStrictEqual(textIds(bowlers), bowlersOf(bowling));
    stopIf(!isRightTeam, `The scores are damaged: innings ${inningsNumber} has the wrong players`);

    const own = deliveries.filter((ball) => textId(ball.innings) === String(innings._id));
    state = replay(stateAtStart(innings, previous && previous.runs + 1), own, sequence);
    const isSame = isDeepStrictEqual(savedFields(innings), inningsFields(state));
    stopIf(!isSame, `The scores are damaged: innings ${inningsNumber} differs from its deliveries`);
    const isOver = state.status === "completed";
    stopIf(
      isOver !== inningsNumber <= inningsOver,
      `The scores are damaged: innings ${inningsNumber} has the wrong status`
    );
    sequence += own.length;
    previous = innings;
  }
  const isCounted = sequence - 1 === ballsSaved && deliveries.length === ballsSaved;
  stopIf(!isCounted, "The scores are damaged: the number of deliveries is wrong");
  return { allInnings, state };
};

// The short text can only show that everything is right. If it does not, the full records
// decide, so only they can stop the simulator. Other errors, such as a lost connection, are
// not a reason to read again: the whole turn must fail.
const checkScores = async (...details) => {
  try {
    const checked = await checkWith(loadShort, ...details);
    if (checked) return checked;
  } catch (error) {
    if (!(error instanceof SimulatorError)) throw error;
  }
  return checkWith(loadFull, ...details);
};

// Loads the live match. Documents made with hydrate() do not remember the session, so
// every save must be given it.
const loadMatch = async (match, session) => {
  // The match's count already includes the ball that this turn plays.
  const { deliveryCount, currentInnings } = match;
  const { allInnings, state } = await checkScores(
    match,
    deliveryCount - 1,
    currentInnings - 1,
    session
  );
  const innings = Innings.hydrate(allInnings.at(-1));
  return { match: Match.hydrate(match), first: allInnings[0], innings, state };
};

// A match may be replaced only if it was really played to the end. Otherwise one that
// was wrongly marked as completed would be abandoned.
const checkFinished = async (match, session) => {
  stopIf(match.currentInnings !== 2, "The finished demo match is damaged: currentInnings");
  const { allInnings } = await checkScores(match, match.deliveryCount, 2, session);
  const [first, second] = allInnings;
  // The result may have been written with the names from before a change.
  const isFirst = teamOf(first.battingTeam) === DEMO_TEAMS[0];
  const names = [DEMO_TEAMS.map(({ record }) => record.name), ...PREVIOUS.map(({ teams }) => teams)];
  const results = names.map(([one, two]) =>
    text.resultText(isFirst ? one : two, first, isFirst ? two : one, second)
  );
  stopIf(!results.includes(match.result), "The finished demo match is damaged: result");
};

// ---- Saving ----

// Saves what follows the last ball of an innings: the next innings, or the result.
const finishInnings = async ({ match, innings, first }, state, place, session) => {
  const batting = teamOf(innings.battingTeam);
  const bowling = otherTeam(batting);
  const isMatchOver = match.currentInnings === 2;
  const summary = isMatchOver
    ? text.resultText(bowling.record.name, first, batting.record.name, state)
    : text.inningsBreakText(batting.record.name, state, bowling.record.name);

  await new Commentary({
    ...place,
    text: summary,
    eventType: isMatchOver ? "matchResult" : "inningsBreak",
  }).save({ session });
  if (isMatchOver) {
    match.set({ status: "completed", result: summary });
  } else {
    await newInnings(match, 2, bowling, batting).save({ session });
    match.set({ currentInnings: 2 });
  }
  await match.save({ session });
};

// The next turn's time. The clock is read when all the other work is done.
const nextTime = (startedAt, finishedAt) =>
  new Date(Math.max(startedAt + TURN_EVERY, finishedAt + MIN_GAP));

// Plays at most one ball of the demo match, and saves everything about it in one
// transaction. Returns null if no ball is due, or else what was saved. It starts nothing
// by itself: something else must call it again for the next ball.
//
// The function given to inTransaction may run several times, but only its last run is
// saved. So it reads everything again each time, and does nothing outside the database.
// Tell viewers about a ball only after playTurn has returned.
//
// Throws a SimulatorError if a person must look at the database. After any other error,
// such as a lost connection, calling it again is safe. The ball may have been saved even
// so, and then the next call finds that and does not play it again.
//
// Tests pass their own clock and random numbers.
const playTurn = async ({ clock = Date.now, random = Math.random } = {}) => {
  let saved;
  await inTransaction(async (session) => {
    saved = null;
    const startedAt = clock();
    const claimed = await claimTurn(startedAt, session);
    if (!claimed) return;

    const live = await continueMatch(claimed.match, session);
    const game = live
      ? await loadMatch(live, session)
      : await startMatch(claimed, startedAt, random, session);
    const { match, innings } = game;

    const ready =
      game.state.bowler === null
        ? startOver(game.state, randomBowler(game.state, random))
        : game.state;
    const { state, delivery } = playBall(ready, randomBall(ready, random));

    const sequence = match.deliveryCount;
    const { overNumber, ballNumber } = delivery;
    const commentary = text.ballText(delivery, nameOf);
    const ball = new Delivery({
      match: match._id,
      innings: innings._id,
      sequence,
      ...delivery,
      commentary,
    });
    await ball.save({ session });
    const place = {
      match: match._id,
      innings: innings._id,
      delivery: ball._id,
      sequence,
      overNumber,
      ballNumber,
    };
    await new Commentary({
      ...place,
      text: commentary,
      eventType: text.ballEvent(delivery),
    }).save({ session });
    innings.set(inningsFields(state));
    await innings.save({ session });
    if (state.status === "completed") await finishInnings(game, state, place, session);

    // This must stay the last write, so that the time covers all the work before it.
    const nextBallAt = nextTime(startedAt, clock());
    const { matchedCount } = await Simulation.updateOne(
      { _id: "demo", turn: claimed.turn },
      { $set: { match: match._id, nextBallAt } },
      { session }
    );
    if (matchedCount !== 1) throw new Error("The simulation record changed during the turn");

    saved = {
      turn: claimed.turn,
      match: String(match._id),
      innings: innings.inningsNumber,
      sequence,
      delivery: String(ball._id),
      isNewMatch: !live,
      isInningsOver: state.status === "completed",
      isMatchOver: match.status === "completed",
      nextBallAt,
    };
  });
  return saved;
};

module.exports = { playTurn, SimulatorError, TURN_EVERY, MIN_GAP };
