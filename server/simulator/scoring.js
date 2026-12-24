// The scoring rules of a T20 innings. These functions only calculate: they use no
// database, clock or random numbers, and never change the objects they are given.
//
// STATE of an innings. Players are identified by text IDs.
//   battingOrder    the 11 batters, in the order they come in
//   bowlers         the players who may bowl, at least 5
//   target          runs needed to win (the other team's score + 1), or null in the
//                   first innings
//   runs, wickets   the team's score
//   balls           legal balls bowled, 0 to 120
//   extras          { wides, noBalls, byes, legByes }, in runs
//   striker         the batter who faces the next ball
//   nonStriker      the batter at the other end
//   bowler          who is bowling this over, or null between overs
//   previousBowler  who bowled the last finished over, or null
//   freeHit         true if the next ball is a free hit
//   batting         { [player]: { runs, balls, fours, sixes, out } } for everyone who
//                   has come in. "balls" is balls faced. "out" is null or the wicketType.
//   bowling         { [player]: { balls, runs, wickets } } for everyone who has bowled
//   status          "in_progress" or "completed"
//   endedBy         null, "target", "allOut" or "overs"
// After the last wicket nobody is left to come in, so that batter's place is null.
//
// BALL, as given to playBall(). Fields that are left out get these values.
const PLAIN_BALL = {
  runs: 0, // off the bat, 0 to 6. 4 and 6 always count as boundaries.
  extras: 0, // all the extra runs. A wide with 2 completed runs is 3.
  extraType: null, // "wide", "noBall", "bye" or "legBye"
  wicketType: null, // "bowled", "caught", "lbw", "stumped", "hitWicket" or "runOut"
  dismissedPlayer: null, // the ID of the batter who is out
};

const BALLS_PER_OVER = 6;
const MAX_BALLS = 120;
const MAX_WICKETS = 10;
const TEAM_SIZE = 11;
const MIN_BOWLERS = 5; // 20 overs, at most 4 each
const MAX_BALLS_PER_BOWLER = 24;

// The most runs each kind of extra can give, and where they are added up. A wide is
// 1 run plus up to 4. A no-ball is always 1, and any other runs came off the bat.
const EXTRAS = {
  wide: { most: 5, total: "wides" },
  noBall: { most: 1, total: "noBalls" },
  bye: { most: 4, total: "byes" },
  legBye: { most: 4, total: "legByes" },
};
const WICKETS = ["bowled", "caught", "lbw", "stumped", "hitWicket", "runOut"];

const isCount = (value) => Number.isInteger(value) && value >= 0;
const sum = (items, field) => items.reduce((total, item) => total + item[field], 0);

// Wides and no-balls are bowled again, so they do not count towards the over.
const isLegal = (extraType) => extraType !== "wide" && extraType !== "noBall";
const penalty = (extraType) => (isLegal(extraType) ? 0 : 1);

// The runs the batters completed, which decide who is on strike. The 1-run penalty
// for a wide or no-ball is not one of them.
const completedRuns = ({ runs, extras, extraType }) => runs + extras - penalty(extraType);

// ---- Checking what was given ----
// Each "...Problem" function returns a short reason, or undefined if all is well.

const teamsProblem = ({ battingOrder, bowlers, target }) => {
  const isTeam = (list) =>
    Array.isArray(list) &&
    list.every((id) => typeof id === "string" && id !== "") &&
    new Set(list).size === list.length;
  if (!isTeam(battingOrder) || battingOrder.length !== TEAM_SIZE) {
    return `battingOrder must list ${TEAM_SIZE} different players`;
  }
  if (!isTeam(bowlers) || bowlers.length < MIN_BOWLERS || bowlers.length > TEAM_SIZE) {
    return `bowlers must list ${MIN_BOWLERS} to ${TEAM_SIZE} different players`;
  }
  if (bowlers.some((id) => battingOrder.includes(id))) {
    return "A player cannot bat and bowl in the same innings";
  }
  if (target !== null && !(isCount(target) && target > 0)) {
    return "target must be null or a whole number above 0";
  }
  return undefined;
};

const isBatterRecord = (record) =>
  [record?.runs, record?.balls, record?.fours, record?.sixes].every(isCount) &&
  record.fours * 4 + record.sixes * 6 <= record.runs &&
  record.runs <= record.balls * 6 &&
  (record.out === null || WICKETS.includes(record.out));

const isBowlerRecord = (record) =>
  [record?.balls, record?.runs, record?.wickets].every(isCount) &&
  record.balls <= MAX_BALLS_PER_BOWLER;

// Compares the players' figures with the team's score and with each other. Expects
// the team's own numbers to have been checked already.
const figuresProblem = (state, batting, bowling) => {
  const batters = Object.values(batting);
  const bowlers = Object.values(bowling);
  const { wides, noBalls, byes, legByes } = state.extras;
  if (!batters.every(isBatterRecord)) return "The batting figures are not valid";
  if (
    !bowlers.every(isBowlerRecord) ||
    !Object.keys(bowling).every((id) => state.bowlers.includes(id))
  ) {
    return "The bowling figures are not valid";
  }

  if (state.runs !== sum(batters, "runs") + wides + noBalls + byes + legByes) {
    return "The runs do not add up";
  }
  if (state.balls !== sum(bowlers, "balls")) return "The balls do not add up";
  // Each no-ball adds 1 to the extras and is a ball faced, but is not a legal ball.
  if (state.balls + noBalls !== sum(batters, "balls")) return "The balls faced do not add up";
  if (state.runs - byes - legByes !== sum(bowlers, "runs")) {
    return "The runs conceded do not add up";
  }

  const dismissals = batters.map(({ out }) => out).filter((out) => out !== null);
  if (state.wickets !== dismissals.length) return "The wickets do not add up";
  if (dismissals.filter((out) => out !== "runOut").length !== sum(bowlers, "wickets")) {
    return "The bowlers' wickets do not add up";
  }
  return undefined;
};

// Checks who is bowling and who bowled last. If previousBowler were wrong, somebody
// could bowl two overs in a row.
const bowlerProblem = ({ balls, bowler, previousBowler }, bowling) => {
  const ballsThisOver = balls % BALLS_PER_OVER;
  if (bowler === null ? ballsThisOver !== 0 : !Object.hasOwn(bowling, bowler)) {
    return "bowler is not valid";
  }
  // Only the current bowler can have an unfinished over.
  const overs = Object.entries(bowling);
  if (
    !overs.every(([id, own]) => own.balls % BALLS_PER_OVER === (id === bowler ? ballsThisOver : 0)) ||
    bowling[bowler]?.balls === MAX_BALLS_PER_BOWLER
  ) {
    return "The bowlers' overs do not add up";
  }
  const isPossible =
    balls < BALLS_PER_OVER
      ? previousBowler === null
      : previousBowler !== bowler && bowling[previousBowler]?.balls >= BALLS_PER_OVER;
  return isPossible ? undefined : "previousBowler is not valid";
};

// Checks that an unfinished innings adds up, so that a damaged one is noticed
// instead of being played on. A mistake that leaves every total right, such as two
// batters' figures being exchanged, cannot be seen here.
const stateProblem = (state) => {
  if (!state || typeof state !== "object") return "The state must be an object";
  if (state.status === "completed") return "The innings is over";
  if (state.status !== "in_progress") return "status is not valid";
  const problem = teamsProblem(state);
  if (problem) return problem;

  const { runs, wickets, balls, target, striker, nonStriker } = state;
  const batting = state.batting ?? {};
  const bowling = state.bowling ?? {};
  const extras = Object.values(EXTRAS).map(({ total }) => state.extras?.[total]);
  if (![runs, wickets, balls, ...extras].every(isCount)) {
    return "Scores must be whole numbers, 0 or more";
  }
  if (wickets >= MAX_WICKETS || balls >= MAX_BALLS || (target !== null && runs >= target)) {
    return "The innings should already be over";
  }

  const wrongFigures = figuresProblem(state, batting, bowling);
  if (wrongFigures) return wrongFigures;

  const arrived = state.battingOrder.slice(0, wickets + 2);
  if (
    Object.keys(batting).length !== arrived.length ||
    !arrived.every((id) => Object.hasOwn(batting, id))
  ) {
    return "The wrong batters have come in";
  }
  const atTheCrease = arrived.filter((id) => batting[id].out === null);
  if (striker === nonStriker || ![striker, nonStriker].every((id) => atTheCrease.includes(id))) {
    return "striker and nonStriker must be the two batters who are not out";
  }
  if (typeof state.freeHit !== "boolean") return "freeHit must be true or false";
  return bowlerProblem(state, bowling);
};

const wicketProblem = (state, ball) => {
  const { extraType, wicketType, dismissedPlayer } = ball;
  if (wicketType === null) {
    return dismissedPlayer === null ? undefined : "dismissedPlayer needs a wicketType";
  }
  if (!WICKETS.includes(wicketType)) return "wicketType is not valid";

  if (wicketType === "runOut") {
    if (![state.striker, state.nonStriker].includes(dismissedPlayer)) {
      return "Only the striker or non-striker can be run out";
    }
    return completedRuns(ball) > 3 ? "Nobody is run out after a boundary" : undefined;
  }

  if (state.freeHit) return "Only a run out is possible on a free hit";
  if (extraType !== null && !(extraType === "wide" && wicketType === "stumped")) {
    return "This wicket is not possible with this extra";
  }
  if (completedRuns(ball) > 0) return "Runs can only be completed with a run out";
  return dismissedPlayer === state.striker ? undefined : "This wicket must be the striker's";
};

// The match ends the moment the winning run is scored, so nothing can follow it.
const winningRunProblem = (state, ball) => {
  if (state.target === null) return undefined;
  const needed = state.target - state.runs;
  const total = ball.runs + ball.extras;
  const completed = completedRuns(ball);
  // The penalty counts at once, before any other runs on the same ball.
  const wonByPenalty = penalty(ball.extraType) >= needed && completed > 0;
  // A boundary counts in full. Batters who run stop once they have won.
  const ranTooFar = completed > 0 && ![4, 6].includes(completed) && total - 1 >= needed;
  if (wonByPenalty || ranTooFar) return "No more runs can be scored after the winning run";
  if (ball.wicketType !== null && total >= needed) return "No wicket can fall after the winning run";
  return undefined;
};

// Why this ball is impossible now, or undefined if it is possible. Expects a state
// that has passed checkReady().
const ballProblem = (state, given) => {
  if (!given || typeof given !== "object") return "The ball must be an object";
  if (!Object.keys(given).every((field) => Object.hasOwn(PLAIN_BALL, field))) {
    return `A ball has only these fields: ${Object.keys(PLAIN_BALL).join(", ")}`;
  }
  const ball = { ...PLAIN_BALL, ...given };
  const { runs, extras, extraType } = ball;

  if (!isCount(runs) || runs > 6) return "runs must be a whole number from 0 to 6";
  if (extraType === null) {
    if (extras !== 0) return "extras need an extraType";
  } else {
    if (!Object.hasOwn(EXTRAS, extraType)) return "extraType is not valid";
    if (!isCount(extras) || extras < 1 || extras > EXTRAS[extraType].most) {
      return "extras is not valid for this extraType";
    }
    if (runs > 0 && extraType !== "noBall") return "Only a no-ball can also have bat runs";
  }
  return wicketProblem(state, ball) ?? winningRunProblem(state, ball);
};

const stopIf = (problem) => {
  if (problem) throw new Error(problem);
};

// Throws unless a ball can be bowled now.
const checkReady = (state) => {
  stopIf(stateProblem(state));
  if (state.bowler === null) throw new Error("Choose a bowler for the next over first");
};

// ---- Playing ----

const newBatter = () => ({ runs: 0, balls: 0, fours: 0, sixes: 0, out: null });

const startInnings = ({ battingOrder, bowlers, target = null }) => {
  stopIf(teamsProblem({ battingOrder, bowlers, target }));
  const [striker, nonStriker] = battingOrder;
  return {
    battingOrder: [...battingOrder],
    bowlers: [...bowlers],
    target,
    runs: 0,
    wickets: 0,
    balls: 0,
    extras: { wides: 0, noBalls: 0, byes: 0, legByes: 0 },
    striker,
    nonStriker,
    bowler: null,
    previousBowler: null,
    freeHit: false,
    batting: { [striker]: newBatter(), [nonStriker]: newBatter() },
    bowling: {},
    status: "in_progress",
    endedBy: null,
  };
};

// Who may bowl the next over: not the last bowler, and nobody who has bowled four.
const availableBowlers = (state) =>
  state.bowlers.filter(
    (id) =>
      id !== state.previousBowler && (state.bowling[id]?.balls ?? 0) < MAX_BALLS_PER_BOWLER
  );

// Returns the state with "bowler" ready to bowl the next over.
const startOver = (state, bowler) => {
  stopIf(stateProblem(state));
  if (state.bowler !== null) throw new Error("This over is not finished");
  if (!availableBowlers(state).includes(bowler)) {
    throw new Error("This player cannot bowl the next over");
  }
  const figures = state.bowling[bowler] ?? { balls: 0, runs: 0, wickets: 0 };
  return { ...state, bowler, bowling: { ...state.bowling, [bowler]: figures } };
};

// Plays one ball. Returns { state, delivery }: the new state, and a record of the ball
// with the field names of the Delivery model (plus nonStriker). Throws if the state is
// damaged or the ball is impossible.
const playBall = (state, given) => {
  checkReady(state);
  stopIf(ballProblem(state, given));
  const ball = { ...PLAIN_BALL, ...given };
  const { runs, extras, extraType, wicketType, dismissedPlayer } = ball;
  const { striker, nonStriker, bowler, target } = state;
  const legal = isLegal(extraType);
  const isWicket = wicketType !== null;

  const score = state.runs + runs + extras;
  const wickets = state.wickets + (isWicket ? 1 : 0);
  const balls = state.balls + (legal ? 1 : 0);
  const overEnds = legal && balls % BALLS_PER_OVER === 0;

  // Everything except a wide is a ball faced, including no-balls, byes and leg byes.
  const facing = state.batting[striker];
  const batting = {
    ...state.batting,
    [striker]: {
      ...facing,
      runs: facing.runs + runs,
      balls: facing.balls + (extraType === "wide" ? 0 : 1),
      fours: facing.fours + (runs === 4 ? 1 : 0),
      sixes: facing.sixes + (runs === 6 ? 1 : 0),
    },
  };

  // Byes and leg byes are not the bowler's fault, and a run out is not their wicket.
  const figures = state.bowling[bowler];
  const conceded = runs + (legal ? 0 : extras);
  const credited = isWicket && wicketType !== "runOut";
  const bowling = {
    ...state.bowling,
    [bowler]: {
      balls: figures.balls + (legal ? 1 : 0),
      runs: figures.runs + conceded,
      wickets: figures.wickets + (credited ? 1 : 0),
    },
  };

  // Who is at each end, in three steps: the runs, then a new batter in place of the one
  // who is out, then the change of ends after an over. In a run out, the unfinished run
  // does not count and the batters are taken not to have crossed on it.
  let ends = [striker, nonStriker];
  if (completedRuns(ball) % 2 === 1) ends.reverse();
  if (isWicket) {
    batting[dismissedPlayer] = { ...batting[dismissedPlayer], out: wicketType };
    const next = state.battingOrder[state.wickets + 2] ?? null;
    if (next !== null) batting[next] = newBatter();
    ends = ends.map((id) => (id === dismissedPlayer ? next : id));
  }
  if (overEnds) ends.reverse();

  let endedBy = null;
  if (target !== null && score >= target) endedBy = "target";
  else if (wickets === MAX_WICKETS) endedBy = "allOut";
  else if (balls === MAX_BALLS) endedBy = "overs";

  const totals = { ...state.extras };
  if (extraType !== null) totals[EXTRAS[extraType].total] += extras;

  return {
    state: {
      ...state,
      runs: score,
      wickets,
      balls,
      extras: totals,
      striker: ends[0],
      nonStriker: ends[1],
      bowler: overEnds ? null : bowler,
      previousBowler: overEnds ? bowler : state.previousBowler,
      // A free hit follows a no-ball, and is kept if that ball is a wide or no-ball.
      freeHit: extraType === "noBall" || (state.freeHit && extraType === "wide"),
      batting,
      bowling,
      status: endedBy === null ? "in_progress" : "completed",
      endedBy,
    },
    delivery: {
      overNumber: Math.floor(state.balls / BALLS_PER_OVER), // the first over is 0
      // 1 to 6. The ball after a wide or no-ball has the same number again.
      ballNumber: (state.balls % BALLS_PER_OVER) + 1,
      batter: striker,
      nonStriker,
      bowler,
      runs,
      extras,
      extraType,
      isWicket,
      wicketType,
      dismissedPlayer,
      isLegalDelivery: legal,
    },
  };
};

// 117 legal balls are written as 19.3: 19 overs and 3 balls.
const oversFrom = (balls) =>
  Number(`${Math.floor(balls / BALLS_PER_OVER)}.${balls % BALLS_PER_OVER}`);

module.exports = {
  startInnings,
  availableBowlers,
  startOver,
  checkReady,
  ballProblem,
  playBall,
  oversFrom,
};
