// Works out what can be said about a match, only from its saved balls. Gemini never calculates
// anything: it gets these sentences, and may choose among them and word them.
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const { ballsAfter } = require("./balls");

const OVERS = 20;
const HOW_OUT = {
  bowled: "bowled",
  caught: "caught",
  lbw: "leg before wicket",
  runOut: "run out",
  stumped: "stumped",
  hitWicket: "hit wicket",
};
const plural = (number, one, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;
// "14.2 overs", but "1 over" and "20 overs"
const oversOf = (balls) =>
  balls % 6 === 0 ? plural(balls / 6, "over") : `${Math.floor(balls / 6)}.${balls % 6} overs`;
const rateOf = (runs, balls) => ((runs * 6) / balls).toFixed(2);
const listOf = (names) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

// "The top scorer for Reds is ..." If several are equal, only what they share is said, so that
// nobody can take one player's balls for another's.
const sayBest = (list, one, many, detail, shared) => {
  if (list.length === 1) return `The ${one} is ${list[0].name} with ${detail(list[0])}.`;
  const names = list.length > 3 ? `${list.length} players` : listOf(list.map(({ name }) => name));
  return `The ${many} are ${names} with ${shared(list[0])} each.`;
};

// ---- Adding up an innings ----

const addUp = (balls) => {
  const total = {
    ...{ runs: 0, wickets: 0, balls: 0, fours: 0, sixes: 0 },
    extras: { wide: 0, noBall: 0, bye: 0, legBye: 0 },
    batters: new Map(),
    bowlers: new Map(),
    outs: [],
    stands: [],
    overs: new Map(),
    last: balls.at(-1) ?? null,
  };
  const entryOf = (map, name, start) => {
    if (!map.has(name)) map.set(name, { name, ...start });
    return map.get(name);
  };
  let isNewStand = true;

  for (const ball of balls) {
    const { runs, extras, extraType, isLegalDelivery, isWicket, wicketType } = ball;
    const batterOf = (name) =>
      entryOf(total.batters, name, { runs: 0, balls: 0, fours: 0, sixes: 0, out: null });
    const batter = batterOf(ball.batter);
    batterOf(ball.nonStriker);
    const bowler = entryOf(total.bowlers, ball.bowler, { balls: 0, runs: 0, wickets: 0 });
    const all = runs + extras;

    total.runs += all;
    batter.runs += runs;
    if (extraType !== "wide") batter.balls++;
    // A six or four off the bat. Byes that reach the boundary are not the batter's.
    for (const [value, kind] of [[4, "fours"], [6, "sixes"]]) {
      if (runs === value) {
        batter[kind]++;
        total[kind]++;
      }
    }
    if (extraType) total.extras[extraType] += extras;
    bowler.runs += runs + (["wide", "noBall"].includes(extraType) ? extras : 0);
    if (isLegalDelivery) {
      total.balls++;
      bowler.balls++;
    }

    if (isNewStand) total.stands.push({ runs: 0, balls: 0, names: [ball.batter, ball.nonStriker] });
    isNewStand = isWicket;
    const stand = total.stands.at(-1);
    stand.runs += all;
    if (isLegalDelivery) stand.balls++;

    if (!total.overs.has(ball.over)) {
      total.overs.set(ball.over, { over: ball.over, bowler: ball.bowler, runs: 0, wickets: 0, legal: 0 });
    }
    const over = total.overs.get(ball.over);
    over.runs += all;
    if (isLegalDelivery) over.legal++;

    if (isWicket) {
      total.wickets++;
      over.wickets++;
      if (wicketType !== "runOut") bowler.wickets++;
      batterOf(ball.dismissedPlayer).out = HOW_OUT[wicketType];
      total.outs.push({
        ...{ name: ball.dismissedPlayer, how: HOW_OUT[wicketType], bowler: ball.bowler },
        ...{ isRunOut: wicketType === "runOut", runs: total.runs, wickets: total.wickets },
      });
    }
  }
  total.hasOpenStand = balls.length > 0 && !isNewStand;
  return total;
};

// All with the best value, because two can be equal.
const bestOf = (list, compare) => {
  const [best, ...others] = [...list].sort(compare);
  return best ? [best, ...others.filter((other) => compare(best, other) === 0)] : [];
};
const topScorers = ({ batters }) => bestOf(batters.values(), (a, b) => b.runs - a.runs);
const bestBowlers = ({ bowlers }) =>
  bestOf(bowlers.values(), (a, b) => b.wickets - a.wickets || a.runs - b.runs);

// ---- Sentences ----

const ballResult = (ball) => {
  const { runs, extras, extraType, isWicket, wicketType, dismissedPlayer } = ball;
  const names = { wide: "wide", noBall: "no-ball", bye: "bye", legBye: "leg bye" };
  const parts = [];
  if (extraType) parts.push(`${plural(extras, "extra run")} (${names[extraType]})`);
  if (runs > 0 || (!extraType && !isWicket)) parts.push(runs === 0 ? "no run" : plural(runs, "run"));
  if (isWicket) parts.push(`${dismissedPlayer} is out, ${HOW_OUT[wicketType]}`);
  return parts.join(" and ");
};

/**
 * Returns a list of { id, innings, text }. Every text is one complete statement, so that a
 * sentence of an answer can be compared with the one fact that it is about.
 * "innings" are { number, batting, bowling, isOver, balls } in order, with the team names.
 */
const factsOf = ({ teams, venue, format, status, result, toss, innings }) => {
  const facts = [];
  const add = (id, text, number = null) => facts.push({ id, innings: number, text });
  add("teams", `${teams.join(" are playing ")} at ${venue} in a ${format} match.`);
  if (toss) add("toss", `${toss.winner} won the toss and chose to ${toss.decision}.`);
  if (status === "completed" && result) add("result", `The match is over: ${result}.`);

  const played = innings.map((one) => ({ ...one, total: addUp(one.balls) }));
  if (played.every(({ balls }) => balls.length === 0)) {
    add("notStarted", "No ball has been bowled yet, so there is no score.");
    return facts;
  }

  for (const { number, batting, bowling, isOver, total } of played) {
    const say = (id, text) => add(`${id}${number}`, text, number);
    const { runs, wickets, balls } = total;
    const verb = isOver ? "finished on" : "are";
    if (!total.last) {
      say("score", `${batting} are about to start their innings.`);
      continue;
    }
    say("score", `${batting} ${verb} ${runs} for ${wickets} after ${oversOf(balls)}.`);
    if (balls > 0) {
      const rate = isOver ? "was" : "is";
      say("runRate", `The run rate of ${batting} ${rate} ${rateOf(runs, balls)} runs per over.`);
    }

    const runsOf = (one) => plural(one.runs, "run");
    say(
      "topScorer",
      sayBest(
        topScorers(total),
        `top scorer for ${batting}`,
        `top scorers for ${batting}`,
        (one) => `${runsOf(one)} off ${plural(one.balls, "ball")}`,
        runsOf
      )
    );
    const figuresOf = (one) => `${plural(one.wickets, "wicket")} for ${runsOf(one)}`;
    say(
      "bestBowler",
      sayBest(
        bestBowlers(total),
        `best bowler for ${bowling}`,
        `best bowlers for ${bowling}`,
        (one) => `${figuresOf(one)} in ${oversOf(one.balls)}`,
        figuresOf
      )
    );

    say("wickets", `${batting} ${isOver ? "lost" : "have lost"} ${plural(wickets, "wicket")}.`);
    const out = total.outs.at(-1);
    if (out) {
      const by = out.isRunOut ? "" : ` off the bowling of ${out.bowler}`;
      say("lastWicket", `The last wicket of ${batting} was ${out.name}, ${out.how}${by}, at ${out.runs} for ${out.wickets}.`);
      say("outs", `Out for ${batting}: ${listOf(total.outs.map(({ name }) => name))}.`);
    }

    const stand = total.stands.at(-1);
    if (!isOver) {
      say(
        "partnership",
        total.hasOpenStand
          ? `The current partnership of ${listOf(stand.names)} is ${plural(stand.runs, "run")} off ${plural(stand.balls, "ball")}.`
          : "A wicket has just fallen, so the next partnership has not started."
      );
    }
    const [bestStand] = bestOf(total.stands, (a, b) => b.runs - a.runs);
    say(
      "bestPartnership",
      `The best partnership for ${batting} is ${plural(bestStand.runs, "run")} off ${plural(bestStand.balls, "ball")} by ${listOf(bestStand.names)}.`
    );

    const { wide, noBall, bye, legBye } = total.extras;
    say(
      "extras",
      `${batting} got ${plural(wide + noBall + bye + legBye, "extra")}: ${plural(wide, "wide")}, ${plural(noBall, "no-ball")}, ${plural(bye, "bye")} and ${plural(legBye, "leg bye")}.`
    );
    say("boundaries", `${batting} hit ${plural(total.fours, "four")} and ${plural(total.sixes, "six", "sixes")}.`);

    // Overs are shown from 1, as on the page. In the data the first one is 0.
    const complete = [...total.overs.values()].filter(({ legal }) => legal === 6).at(-1);
    if (complete) {
      say(
        "lastOver",
        `The last complete over for ${batting} was over ${complete.over + 1}, bowled by ${complete.bowler}: ${plural(complete.runs, "run")} and ${plural(complete.wickets, "wicket")}.`
      );
    }
    const now = total.overs.get(total.last.over);
    if (!isOver && now.legal < 6) {
      say(
        "currentOver",
        `Over ${now.over + 1} is being bowled by ${now.bowler}: ${plural(now.runs, "run")} and ${plural(now.wickets, "wicket")} so far.`
      );
    }
    say("lastBall", `The last ball of ${batting} was bowled by ${total.last.bowler} to ${total.last.batter}: ${ballResult(total.last)}.`);

    if (!isOver) {
      const { batter, nonStriker, isWicket, dismissedPlayer } = total.last;
      const there = [batter, nonStriker].filter((name) => !(isWicket && name === dismissedPlayer));
      const isOne = there.length === 1;
      say("batting", `${listOf(there)} ${isOne ? "is" : "are"} batting for ${batting}${isOne ? ", and a new batter is coming in" : ""}.`);
      say("ballsLeft", `${plural(OVERS * 6 - balls, "ball")} are left in the innings of ${batting}.`);
    }
    for (const { name, runs: made, balls: faced, fours, sixes, out: how } of total.batters.values()) {
      add(
        `batter:${name}`,
        `${name} ${how ? `was out ${how} for` : isOver ? "was not out on" : "is not out on"} ${plural(made, "run")} off ${plural(faced, "ball")}, with ${plural(fours, "four")} and ${plural(sixes, "six", "sixes")}.`,
        number
      );
    }
    for (const { name, wickets: taken, runs: given, balls: bowled } of total.bowlers.values()) {
      add(`bowler:${name}`, `${name} has bowled ${oversOf(bowled)} for ${plural(given, "run")} and ${plural(taken, "wicket")}.`, number);
    }
  }

  // The chase
  const [first, second] = played;
  if (["T20", "ODI"].includes(format) && first.isOver && second) {
    const target = first.total.runs + 1;
    add("target", `${second.batting} ${second.isOver ? "had" : "have"} a target of ${plural(target, "run")}.`, 2);
    if (!second.isOver) {
      const needed = target - second.total.runs;
      const left = OVERS * 6 - second.total.balls;
      add("needed", `${second.batting} need ${plural(needed, "run")} from ${plural(left, "ball")}.`, 2);
      add("requiredRate", `The required run rate for ${second.batting} is ${rateOf(needed, left)} runs per over.`, 2);
    }
  }
  return facts;
};

// ---- Reading a match ----

const loadMatchData = async (id) => {
  const match = await Match.findById(id)
    .select(["team1", "team2", "format", "venue", "status", "result", "tossWinner", "tossDecision"])
    .populate("team1 team2", "name")
    .lean();
  if (!match) return null;
  // The balls first. An innings that ends in between is then only noticed one ball too early
  // or not at all, so "isOver" is taken from the balls that belong to it.
  const balls = [];
  for await (const batch of ballsAfter(String(match._id), 0)) balls.push(...batch);
  const stored = await Innings.find({ match: match._id })
    .select(["inningsNumber", "battingTeam", "bowlingTeam", "status", "runs", "balls", "wickets"])
    .sort({ inningsNumber: 1 })
    .lean();

  const teams = [match.team1, match.team2];
  const nameOf = (team) =>
    teams.find((one) => one && String(one._id) === String(team))?.name ?? "Unknown team";
  const innings = stored.map((one) => {
    const own = balls.filter((ball) => ball.innings === one.inningsNumber);
    const runs = own.reduce((sum, { totalRuns }) => sum + totalRuns, 0);
    const legal = own.filter(({ isLegalDelivery }) => isLegalDelivery).length;
    const isWhole = runs === one.runs && legal === one.balls;
    return {
      number: one.inningsNumber,
      batting: nameOf(one.battingTeam),
      bowling: nameOf(one.bowlingTeam),
      isOver: one.status === "completed" && isWhole,
      balls: own,
    };
  });
  return {
    id: String(match._id),
    teams: teams.map((team) => team?.name ?? "Unknown team"),
    venue: match.venue,
    format: match.format,
    status: match.status,
    result: match.result,
    toss: match.tossWinner && match.tossDecision
      ? { winner: nameOf(match.tossWinner), decision: match.tossDecision }
      : null,
    // An innings that began after the balls were read is left out.
    innings: innings.filter(({ number }) => number === 1 || innings[number - 2]?.isOver),
    lastSeq: balls.at(-1)?.seq ?? 0,
  };
};

module.exports = { addUp, factsOf, loadMatchData };
