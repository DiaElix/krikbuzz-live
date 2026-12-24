require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const vm = require("node:vm");
const Delivery = require("../models/Delivery");
const Innings = require("../models/Innings");
const scoring = require("../simulator/scoring");
const { randomBall, randomBowler } = require("../simulator/randomBall");

const { startInnings, startOver, playBall, availableBowlers, oversFrom } = scoring;

const ids = (letter) =>
  Array.from({ length: 11 }, (_, i) => letter.repeat(22) + String(i + 1).padStart(2, "0"));
const BATTERS = ids("a");
const BOWLERS = ids("b").slice(0, 6);
const [A, B, C, D] = BATTERS; // A faces first
const [X, Y, Z] = BOWLERS;

// Makes any later change to an object an error, including inside it.
const freeze = (value) => {
  if (value && typeof value === "object") Object.values(Object.freeze(value)).forEach(freeze);
  return value;
};
const begin = (options) =>
  freeze(startOver(startInnings({ battingOrder: BATTERS, bowlers: BOWLERS, ...options }), X));
const play = (state, ...balls) =>
  balls.reduce((now, ball) => freeze(playBall(now, ball).state), state);
const repeat = (count, ball) => Array(count).fill(ball);

const DOT = {};
const run = (runs) => ({ runs });
const wide = (extras = 1) => ({ extras, extraType: "wide" });
const noBall = (runs = 0) => ({ runs, extras: 1, extraType: "noBall" });
const bye = (extras) => ({ extras, extraType: "bye" });
const legBye = (extras) => ({ extras, extraType: "legBye" });
const out = (wicketType, dismissedPlayer = A, more) => ({ wicketType, dismissedPlayer, ...more });

// Bowls whole overs of dot balls until "balls" legal balls have been bowled.
const bowlDots = (state, balls) => {
  let now = state;
  while (now.balls < balls) {
    if (now.bowler === null) now = startOver(now, randomBowler(now, () => 0));
    now = playBall(now, DOT).state;
  }
  return freeze(now);
};
const fails = (state, ball, reason) => assert.throws(() => playBall(state, ball), reason);

// ---- Runs and extras ----

// What one ball does to a new innings, with A facing and X bowling.
const ONE_BALL = [
  // ball, team runs, legal, A's runs, A's balls faced, X's runs, facing next
  ["dot ball", DOT, 0, true, 0, 1, 0, A],
  ["single", run(1), 1, true, 1, 1, 1, B],
  ["two", run(2), 2, true, 2, 1, 2, A],
  ["three", run(3), 3, true, 3, 1, 3, B],
  ["four", run(4), 4, true, 4, 1, 4, A],
  ["five", run(5), 5, true, 5, 1, 5, B],
  ["six", run(6), 6, true, 6, 1, 6, A],
  ["wide", wide(), 1, false, 0, 0, 1, A],
  ["wide and 1 completed run", wide(2), 2, false, 0, 0, 2, B],
  ["wide and 2 completed runs", wide(3), 3, false, 0, 0, 3, A],
  ["wide and 3 completed runs", wide(4), 4, false, 0, 0, 4, B],
  ["wide to the boundary", wide(5), 5, false, 0, 0, 5, A],
  ["no-ball", noBall(), 1, false, 0, 1, 1, A],
  ["no-ball and 1 off the bat", noBall(1), 2, false, 1, 1, 2, B],
  ["no-ball and 2 off the bat", noBall(2), 3, false, 2, 1, 3, A],
  ["no-ball hit for four", noBall(4), 5, false, 4, 1, 5, A],
  ["no-ball hit for six", noBall(6), 7, false, 6, 1, 7, A],
  ["1 bye", bye(1), 1, true, 0, 1, 0, B],
  ["2 byes", bye(2), 2, true, 0, 1, 0, A],
  ["3 byes", bye(3), 3, true, 0, 1, 0, B],
  ["4 byes", bye(4), 4, true, 0, 1, 0, A],
  ["1 leg bye", legBye(1), 1, true, 0, 1, 0, B],
  ["2 leg byes", legBye(2), 2, true, 0, 1, 0, A],
  ["3 leg byes", legBye(3), 3, true, 0, 1, 0, B],
  ["4 leg byes", legBye(4), 4, true, 0, 1, 0, A],
];

for (const [name, ball, total, legal, batRuns, faced, conceded, next] of ONE_BALL) {
  test(`one ball: ${name}`, () => {
    const { state, delivery } = playBall(begin(), ball);
    assert.deepEqual([state.runs, state.wickets, state.balls], [total, 0, legal ? 1 : 0]);
    assert.deepEqual(state.batting[A], {
      runs: batRuns,
      balls: faced,
      fours: batRuns === 4 ? 1 : 0,
      sixes: batRuns === 6 ? 1 : 0,
      out: null,
    });
    assert.deepEqual(state.batting[B], { runs: 0, balls: 0, fours: 0, sixes: 0, out: null });
    assert.deepEqual(state.bowling[X], { balls: legal ? 1 : 0, runs: conceded, wickets: 0 });
    assert.deepEqual([state.striker, state.nonStriker], next === A ? [A, B] : [B, A]);
    assert.equal(delivery.isLegalDelivery, legal);
  });
}

test("each kind of extra is added up separately", () => {
  const balls = [wide(), wide(5), noBall(4), bye(2), legBye(1), legBye(4)];
  assert.deepEqual(play(begin(), ...balls).extras, { wides: 6, noBalls: 1, byes: 2, legByes: 5 });
});

test("the delivery record describes the ball", () => {
  const { state, delivery } = playBall(play(begin(), DOT, run(1)), noBall(1));
  assert.deepEqual(delivery, {
    overNumber: 0,
    ballNumber: 3,
    batter: B,
    nonStriker: A,
    bowler: X,
    runs: 1,
    extras: 1,
    extraType: "noBall",
    isWicket: false,
    wicketType: null,
    dismissedPlayer: null,
    isLegalDelivery: false,
  });
  // A no-ball is bowled again, so the next ball has the same number.
  assert.equal(playBall(state, DOT).delivery.ballNumber, 3);
});

// ---- Overs ----

test("an over has six legal balls, without counting wides and no-balls", () => {
  const five = play(begin(), wide(), DOT, noBall(), DOT, wide(5), DOT, DOT, DOT);
  assert.deepEqual([five.balls, five.bowler], [5, X]);

  const { state, delivery } = playBall(five, DOT);
  assert.deepEqual([delivery.overNumber, delivery.ballNumber], [0, 6]);
  assert.deepEqual([state.balls, state.bowler, state.previousBowler], [6, null, X]);
  assert.equal(state.bowling[X].balls, 6);

  const next = playBall(startOver(state, Y), DOT).delivery;
  assert.deepEqual([next.overNumber, next.ballNumber, next.bowler], [1, 1, Y]);
});

test("the batters change ends after an over, as well as for the runs", () => {
  const five = play(begin(), ...repeat(5, DOT));
  const facingNext = [
    [DOT, B],
    [run(1), A], // changed for the run, and back for the over
    [run(2), B],
    [run(3), A],
    [run(4), B],
    [bye(1), A],
    [legBye(2), B],
    // These do not end the over.
    [wide(), A],
    [wide(2), B],
    [noBall(), A],
    [noBall(1), B],
  ];
  for (const [ball, next] of facingNext) {
    assert.equal(play(five, ball).striker, next, JSON.stringify(ball));
  }
});

test("overs are written as overs and balls", () => {
  const cases = { 0: 0, 5: 0.5, 6: 1, 7: 1.1, 117: 19.3, 120: 20 };
  for (const [balls, overs] of Object.entries(cases)) assert.equal(oversFrom(Number(balls)), overs);
});

test("nobody bowls two overs in a row, or more than four", () => {
  const afterOne = bowlDots(begin(), 6);
  assert.throws(() => playBall(afterOne, DOT), /Choose a bowler/);
  assert.throws(() => startOver(afterOne, X), /cannot bowl/);
  assert.throws(() => startOver(afterOne, A), /cannot bowl/);
  assert.throws(() => startOver(begin(), Y), /not finished/);

  let state = begin();
  for (let over = 1; over <= 8; over++) {
    state = play(state, ...repeat(6, DOT));
    if (over < 8) state = startOver(state, over % 2 ? Y : X);
  }
  assert.deepEqual([state.bowling[X].balls, state.bowling[Y].balls], [24, 24]);
  assert.deepEqual(availableBowlers(state), BOWLERS.slice(2));
  // X did not bowl the last over, but has bowled four.
  assert.throws(() => startOver(state, X), /cannot bowl/);
  assert.equal(startOver(state, Z).bowler, Z);
});

// ---- Wickets ----

test("a wicket is the striker's, and the new batter faces the next ball", () => {
  for (const wicketType of ["bowled", "caught", "lbw", "stumped", "hitWicket"]) {
    const { state, delivery } = playBall(begin(), out(wicketType));
    assert.deepEqual([state.wickets, state.balls, state.runs], [1, 1, 0]);
    assert.deepEqual([state.striker, state.nonStriker], [C, B], wicketType);
    assert.deepEqual([state.batting[A].out, state.batting[A].balls], [wicketType, 1]);
    assert.equal(state.batting[C].balls, 0);
    assert.equal(state.bowling[X].wickets, 1);
    assert.deepEqual([delivery.isWicket, delivery.dismissedPlayer], [true, A]);
  }
});

test("after a wicket on the last ball of an over, the other batter faces", () => {
  const state = play(begin(), ...repeat(5, DOT), out("caught"));
  assert.deepEqual([state.striker, state.nonStriker], [B, C]);
});

test("a run out can be either batter, and is not the bowler's wicket", () => {
  const cases = [
    // who is out, completed runs, then the new striker and non-striker
    [A, 0, C, B],
    [B, 0, A, C],
    [A, 1, B, C],
    [B, 1, C, A],
    [A, 2, C, B],
    [B, 2, A, C],
    [A, 3, B, C],
    [B, 3, C, A],
  ];
  for (const [player, runs, striker, nonStriker] of cases) {
    const label = `${player === A ? "striker" : "non-striker"} after ${runs}`;
    const state = play(begin(), out("runOut", player, { runs }));
    assert.deepEqual([state.striker, state.nonStriker], [striker, nonStriker], label);
    assert.deepEqual([state.runs, state.wickets, state.batting[A].runs], [runs, 1, runs], label);
    assert.deepEqual([state.batting[A].balls, state.batting[B].balls], [1, 0], label);
    assert.equal(state.batting[player].out, "runOut");
    assert.deepEqual(state.bowling[X], { balls: 1, runs, wickets: 0 });
  }

  // On the last ball of an over the batters change ends as well.
  const last = play(begin(), ...repeat(5, DOT), out("runOut", B, { runs: 1 }));
  assert.deepEqual([last.striker, last.nonStriker], [A, C]);
});

test("run outs and stumpings can happen with extras", () => {
  const stumped = play(begin(), out("stumped", A, wide()));
  assert.deepEqual([stumped.runs, stumped.wickets, stumped.balls], [1, 1, 0]);
  assert.deepEqual([stumped.batting[A].balls, stumped.bowling[X].wickets], [0, 1]);

  for (const extra of [wide(2), noBall(1), bye(1), legBye(1)]) {
    const state = play(begin(), out("runOut", B, extra));
    // One completed run, so B had reached the striker's end.
    assert.deepEqual([state.striker, state.nonStriker], [C, A], extra.extraType);
    assert.deepEqual([state.wickets, state.bowling[X].wickets], [1, 0]);
  }
});

test("impossible wickets are refused", () => {
  const state = begin();
  for (const wicketType of ["bowled", "caught", "lbw", "hitWicket"]) {
    for (const extra of [wide(), noBall(), bye(1), legBye(1)]) {
      fails(state, out(wicketType, A, extra), /not possible with this extra/);
    }
    fails(state, out(wicketType, A, run(1)), /only be completed with a run out/);
    fails(state, out(wicketType, B), /must be the striker's/);
  }
  for (const extra of [noBall(), bye(1), legBye(1)]) {
    fails(state, out("stumped", A, extra), /not possible with this extra/);
  }
  fails(state, out("stumped", A, wide(2)), /only be completed with a run out/);
  fails(state, out("runOut", C), /Only the striker or non-striker/);
  fails(state, out("runOut", null), /Only the striker or non-striker/);
  for (const four of [run(4), run(6), bye(4), wide(5), noBall(4)]) {
    fails(state, out("runOut", A, four), /after a boundary/);
  }
  fails(state, out("retired"), /wicketType is not valid/);
  fails(state, { dismissedPlayer: A }, /needs a wicketType/);
});

test("the tenth wicket can be the non-striker's run out", () => {
  let state = begin();
  for (let wicket = 1; wicket <= 9; wicket++) {
    if (state.bowler === null) state = startOver(state, Y);
    state = play(state, out("bowled", state.striker));
  }
  const { striker, nonStriker } = state;
  const end = play(state, out("runOut", nonStriker, run(1)));
  assert.deepEqual([end.wickets, end.runs, end.endedBy], [10, 1, "allOut"]);
  // They completed a run, so the empty place is at the striker's end.
  assert.deepEqual([end.striker, end.nonStriker], [null, striker]);
  assert.deepEqual([end.batting[striker].out, end.batting[nonStriker].out], [null, "runOut"]);
  assert.equal(end.bowling[X].wickets + end.bowling[Y].wickets, 9);
});

// ---- Free hits ----

test("a free hit follows a no-ball, and is kept after a wide or no-ball", () => {
  let state = begin();
  const steps = [
    [DOT, false],
    [wide(), false], // a wide alone does not give one
    [noBall(4), true],
    [wide(), true],
    [noBall(), true],
    [wide(5), true],
    [run(6), false],
    [noBall(), true],
    [bye(1), false],
    [noBall(), true],
    [out("runOut", A, noBall()), true],
  ];
  for (const [ball, expected] of steps) {
    state = play(state, ball);
    assert.equal(state.freeHit, expected, JSON.stringify(ball));
  }
});

test("only a run out is possible on a free hit", () => {
  const state = play(begin(), noBall());
  for (const wicketType of ["bowled", "caught", "lbw", "stumped", "hitWicket"]) {
    fails(state, out(wicketType), /free hit/);
  }
  fails(state, out("stumped", A, wide()), /free hit/);
  const after = play(state, out("runOut", A));
  assert.deepEqual([after.wickets, after.freeHit], [1, false]);
});

test("a free hit can be the ball that ends the over", () => {
  const state = play(begin(), ...repeat(5, DOT), noBall(), wide());
  assert.deepEqual([state.balls, state.freeHit], [5, true]);
  const next = play(state, DOT);
  assert.deepEqual([next.balls, next.freeHit], [6, false]);
});

// ---- The end of an innings ----

test("the innings ends at ten wickets", () => {
  let state = begin();
  for (let wicket = 1; wicket <= 10; wicket++) {
    if (state.bowler === null) state = startOver(state, randomBowler(state, () => 0));
    assert.equal(state.status, "in_progress");
    state = play(state, out("bowled", state.striker));
  }
  assert.deepEqual([state.wickets, state.status, state.endedBy], [10, "completed", "allOut"]);
  assert.equal(Object.keys(state.batting).length, 11);
  assert.equal([state.striker, state.nonStriker].filter((id) => id === null).length, 1);
  fails(state, DOT, /innings is over/);
  assert.throws(() => startOver(state, Z), /innings is over/);
  assert.throws(() => randomBall(state), /innings is over/);
});

test("the innings ends after 120 legal balls, but not on an extra", () => {
  const almost = bowlDots(begin(), 119);
  for (const extra of [wide(), noBall()]) {
    const state = play(almost, extra);
    assert.deepEqual([state.balls, state.status], [119, "in_progress"]);
  }
  const state = play(almost, run(4));
  assert.deepEqual([state.balls, state.status, state.endedBy], [120, "completed", "overs"]);

  // Ten wickets on the last ball counts as all out.
  let nine = begin();
  nine = play(nine, ...repeat(6, DOT));
  for (let wicket = 1; wicket <= 9; wicket++) {
    if (nine.bowler === null) nine = startOver(nine, randomBowler(nine, () => 0));
    nine = play(nine, out("bowled", nine.striker));
  }
  nine = bowlDots(nine, 119);
  assert.equal(play(nine, out("bowled", nine.striker)).endedBy, "allOut");
});

test("the innings ends when the other team's score is passed, not when it is equalled", () => {
  // The other team made 10, so 11 wins.
  const level = play(begin({ target: 11 }), run(6), run(4));
  assert.deepEqual([level.runs, level.status], [10, "in_progress"]);

  for (const ball of [run(1), run(4), run(6), wide(), noBall(), bye(1), legBye(4)]) {
    const state = play(level, ball);
    assert.deepEqual([state.status, state.endedBy], ["completed", "target"], JSON.stringify(ball));
  }
  // A tie: the balls run out with the scores level.
  const tied = play(bowlDots(level, 119), DOT);
  assert.deepEqual([tied.runs, tied.endedBy], [10, "overs"]);
  // Winning off the last ball counts as reaching the target.
  assert.equal(play(bowlDots(level, 119), run(1)).endedBy, "target");
});

test("nothing can follow the winning run", () => {
  const needs = (runs) => begin({ target: runs });
  for (const ball of [run(2), run(3), bye(2), wide(2), noBall(1), wide(5), noBall(4), noBall(6)]) {
    fails(needs(1), ball, /after the winning run/);
  }
  fails(needs(2), run(3), /after the winning run/);
  // Five is not a boundary, so the batters stop when they have won.
  for (const runs of [1, 2, 3, 4]) fails(needs(runs), run(5), /after the winning run/);
  assert.equal(play(needs(5), run(5)).endedBy, "target");
  fails(needs(2), noBall(2), /after the winning run/);
  fails(needs(1), out("runOut", A, run(1)), /No wicket can fall/);
  fails(needs(1), out("stumped", A, wide()), /No wicket can fall/);

  assert.equal(play(needs(2), run(2)).endedBy, "target");
  assert.equal(play(needs(2), run(6)).runs, 6);
  assert.equal(play(needs(2), noBall(1)).endedBy, "target");
  assert.equal(play(needs(2), out("runOut", A, run(1))).status, "in_progress");
});

// ---- Bad input ----

test("impossible or malformed balls are refused", () => {
  const state = begin();
  const cases = [
    [undefined, /must be an object/],
    [null, /must be an object/],
    ["four", /must be an object/],
    [{ run: 4 }, /only these fields/],
    [{ isWicket: true }, /only these fields/],
    [run(-1), /runs must be/],
    [run(7), /runs must be/],
    [run(1.5), /runs must be/],
    [run("4"), /runs must be/],
    [run(NaN), /runs must be/],
    [run(undefined), /runs must be/],
    [{ extras: 1 }, /need an extraType/],
    [{ extras: 1, extraType: "penalty" }, /extraType is not valid/],
    [{ extras: 1, extraType: "toString" }, /extraType is not valid/],
    [{ extraType: "wide" }, /extras is not valid/],
    [wide(6), /extras is not valid/],
    [wide(1.5), /extras is not valid/],
    [bye(5), /extras is not valid/],
    [legBye(-1), /extras is not valid/],
    [{ extras: 2, extraType: "noBall" }, /extras is not valid/],
    [{ ...wide(), runs: 1 }, /Only a no-ball/],
    [{ ...bye(1), runs: 1 }, /Only a no-ball/],
    [{ ...legBye(1), runs: 1 }, /Only a no-ball/],
  ];
  for (const [ball, reason] of cases) fails(state, ball, reason);
});

test("an innings needs two proper teams and a proper target", () => {
  const start = (change) => () =>
    startInnings({ battingOrder: BATTERS, bowlers: BOWLERS, ...change });
  const cases = [
    [{ battingOrder: BATTERS.slice(1) }, /battingOrder/],
    [{ battingOrder: [...BATTERS.slice(1), B] }, /battingOrder/],
    [{ battingOrder: [...BATTERS.slice(1), 7] }, /battingOrder/],
    [{ battingOrder: undefined }, /battingOrder/],
    [{ bowlers: BOWLERS.slice(0, 4) }, /bowlers/],
    [{ bowlers: [...BOWLERS, X] }, /bowlers/],
    [{ bowlers: [...BOWLERS, A] }, /cannot bat and bowl/],
    [{ target: 0 }, /target/],
    [{ target: 10.5 }, /target/],
    [{ target: "11" }, /target/],
  ];
  for (const [change, reason] of cases) assert.throws(start(change), reason);
});

test("a damaged innings is refused instead of being played on", () => {
  const good = play(begin({ target: 50 }), run(1), wide(), out("bowled", B));
  assert.equal(play(good, DOT).balls, 3); // it is fine as it is
  const cases = [
    [{ runs: 3 }, /runs do not add up/],
    [{ runs: -1 }, /whole numbers/],
    [{ runs: "2" }, /whole numbers/],
    [{ extras: { ...good.extras, byes: 1 } }, /runs do not add up/],
    [{ extras: undefined }, /whole numbers/],
    [{ balls: 3 }, /balls do not add up/],
    [{ wickets: 0 }, /wickets do not add up/],
    [{ wickets: 10 }, /already be over/],
    [{ balls: 120 }, /already be over/],
    [{ target: 2 }, /already be over/],
    [{ target: undefined }, /target/],
    [{ batting: undefined }, /runs do not add up/],
    [{ bowling: undefined }, /balls do not add up/],
    [{ battingOrder: [...BATTERS].reverse() }, /wrong batters/],
    [{ battingOrder: [...BATTERS, "extra"] }, /battingOrder/],
    [{ battingOrder: [...BATTERS.slice(0, 10), A] }, /battingOrder/],
    [{ batting: { ...good.batting, [D]: good.batting[C] } }, /wrong batters/], // not in yet
    [{ striker: B }, /not out/], // B was bowled
    [{ striker: null }, /not out/],
    [{ striker: good.nonStriker }, /not out/],
    [{ bowler: null }, /bowler is not valid/], // in the middle of an over
    [{ bowler: Y }, /bowler is not valid/],
    [{ freeHit: undefined }, /freeHit/],
    [{ status: "paused" }, /status/],
  ];
  for (const [change, reason] of cases) {
    const damaged = freeze({ ...good, ...change });
    fails(damaged, DOT, reason);
    assert.throws(() => randomBall(damaged), reason);
  }
  for (const state of [undefined, null, 5]) fails(state, DOT, /must be an object/);
});

test("players' figures that are missing or do not agree are refused", () => {
  // A: 4 and a single. B: faced a no-ball, then bowled. X conceded 6 and took a wicket.
  const good = play(begin(), run(4), run(1), noBall(), DOT, out("runOut", A), bye(2));
  assert.equal(play(good, DOT).balls, 6);
  const change = (part, id, values) => ({ [part]: { ...good[part], [id]: { ...good[part][id], ...values } } });
  const batter = (values) => change("batting", A, values);
  const bowler = (values) => change("bowling", X, values);

  const BATTING = /batting figures are not valid/;
  const BOWLING = /bowling figures are not valid/;
  const cases = [
    ...["runs", "balls", "fours", "sixes"].flatMap((field) =>
      [undefined, null, NaN, -1, 1.5, "1"].map((value) => [batter({ [field]: value }), BATTING])
    ),
    [batter({ out: undefined }), BATTING],
    [batter({ out: "retired" }), BATTING],
    [batter({ fours: 2 }), BATTING], // 8 runs in fours, but only 5 runs
    [batter({ sixes: 1 }), BATTING],
    [batter({ balls: 0 }), BATTING], // 5 runs without facing a ball
    [batter({ balls: 3 }), /balls faced do not add up/],
    [batter({ runs: 6 }), /runs do not add up/],
    [batter({ out: null }), /wickets do not add up/],
    [batter({ out: "caught" }), /bowlers' wickets do not add up/],
    [{ batting: { ...good.batting, [A]: null } }, BATTING],

    ...["balls", "runs", "wickets"].flatMap((field) =>
      [undefined, null, NaN, -1, 1.5, "1"].map((value) => [bowler({ [field]: value }), BOWLING])
    ),
    [bowler({ balls: 25 }), BOWLING],
    [bowler({ balls: 4 }), /balls do not add up/],
    [bowler({ runs: 7 }), /runs conceded do not add up/],
    [bowler({ runs: 8 }), /runs conceded do not add up/], // the byes are not X's
    [bowler({ wickets: 1 }), /bowlers' wickets do not add up/], // it was a run out
    [{ bowling: { ...good.bowling, [Y]: null } }, BOWLING],
    [change("bowling", C, { balls: 0, runs: 0, wickets: 0 }), BOWLING], // C is batting
  ];
  for (const [values, reason] of cases) {
    const damaged = freeze({ ...good, ...values });
    fails(damaged, DOT, reason);
    assert.throws(() => randomBall(damaged), reason);
  }
});

test("a wrong bowler or previousBowler is refused", () => {
  const PREVIOUS = /previousBowler is not valid/;
  const OVERS = /bowlers' overs do not add up/;
  fails({ ...play(begin(), DOT), previousBowler: X }, DOT, PREVIOUS); // still the first over

  // Between overs: nobody can hide that X bowled the last one.
  const between = bowlDots(begin(), 6);
  for (const previousBowler of [undefined, null, Y, A]) {
    assert.throws(() => startOver({ ...between, previousBowler }, X), PREVIOUS);
  }
  assert.throws(() => startOver(between, X), /cannot bowl/);

  // During Y's first over.
  const during = play(startOver(between, Y), DOT);
  assert.equal(play(during, DOT).balls, 8);
  for (const previousBowler of [undefined, null, Y, Z]) {
    fails({ ...during, previousBowler }, DOT, PREVIOUS);
  }
  fails({ ...during, bowler: X, previousBowler: Y }, DOT, OVERS); // changed in mid-over

  // During X's second over, the third of the innings. X did not bowl the one before.
  const third = play(startOver(play(during, ...repeat(5, DOT)), X), DOT);
  assert.equal(play(third, DOT).balls, 14);
  fails({ ...third, previousBowler: X }, DOT, PREVIOUS);

  // Four overs are the most, even if the state says that a fifth has begun.
  let four = begin();
  for (let over = 1; over <= 8; over++) {
    four = play(four, ...repeat(6, DOT));
    if (over < 8) four = startOver(four, over % 2 ? Y : X);
  }
  fails({ ...four, bowler: X }, DOT, OVERS);
});

test("nothing that is passed in is ever changed", () => {
  // The other tests freeze every state, so a change would be an error there. This
  // compares ordinary objects as well.
  const teams = { battingOrder: [...BATTERS], bowlers: [...BOWLERS] };
  const empty = startInnings(teams);
  teams.battingOrder.reverse();
  assert.equal(empty.striker, A);
  assert.deepEqual(empty.battingOrder, BATTERS);

  let state = startOver(empty, X);
  for (const ball of [run(1), noBall(4), wide(), bye(1), out("runOut", A, run(1)), legBye(2)]) {
    const before = structuredClone([state, ball]);
    const next = playBall(state, ball).state;
    assert.deepEqual([state, ball], before);
    state = next;
  }
});

// ---- Random balls ----

// Always gives the same numbers for the same seed (the "mulberry32" method).
const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const playInnings = (random, target = null) => {
  let state = freeze(startInnings({ battingOrder: BATTERS, bowlers: BOWLERS.slice(0, 5), target }));
  const deliveries = [];
  while (state.status === "in_progress") {
    if (state.bowler === null) state = freeze(startOver(state, randomBowler(state, random)));
    const result = playBall(state, randomBall(state, random));
    state = freeze(result.state);
    deliveries.push(result.delivery);
  }
  return { state, deliveries };
};

test("the same random numbers always give the same innings", () => {
  assert.deepEqual(playInnings(seeded(7)), playInnings(seeded(7)));
  assert.notDeepEqual(playInnings(seeded(7)), playInnings(seeded(8)));

  // One number is used for each choice, and the ends of the range work.
  let used = 0;
  assert.deepEqual(randomBall(begin(), () => (used++, 0)), {});
  assert.equal(used, 1);
  const last = randomBall(begin(), () => 1 - Number.EPSILON / 2);
  assert.deepEqual(last, { runs: 1, wicketType: "runOut", dismissedPlayer: B });
  for (const bad of [1, -0.1, NaN, undefined, "0.5"]) {
    assert.throws(() => randomBall(begin(), () => bad), /random must return/);
  }
});

test("Math.random is used if no random function is given", (t) => {
  const random = t.mock.method(Math, "random", () => 0);
  assert.deepEqual(randomBall(begin()), {});
  assert.equal(randomBowler(startInnings({ battingOrder: BATTERS, bowlers: BOWLERS })), X);
  assert.equal(random.mock.callCount(), 2);
});

// Every ball the generator chooses as the random number goes evenly from 0 to 1, so
// how often each one appears here is exactly how likely it is.
const STEPS = 20000;
const sweep = (state) => Array.from({ length: STEPS }, (_, i) => randomBall(state, () => i / STEPS));

// The kinds of ball the generator can choose in this state.
const kinds = (state) =>
  new Set(
    sweep(state).map(({ runs = 0, extras = 0, extraType, wicketType }) =>
      [wicketType ?? extraType ?? "bat", runs + extras].join(" ")
    )
  );

test("each kind of random ball is as likely as in real T20 cricket", () => {
  const balls = sweep(begin());
  const percent = (test) => (100 * balls.filter(test).length) / STEPS;
  const plain = ({ extraType, wicketType }) => !extraType && !wicketType;
  const ranges = [
    // what, the percentage of balls, the lowest and the highest allowed
    ["dot balls", percent((ball) => plain(ball) && !ball.runs), 28, 36],
    ["singles", percent((ball) => plain(ball) && ball.runs === 1), 32, 40],
    ["fours", percent((ball) => plain(ball) && ball.runs === 4), 8, 13],
    ["sixes", percent((ball) => plain(ball) && ball.runs === 6), 3, 6],
    ["wides", percent((ball) => ball.extraType === "wide"), 2, 4],
    ["no-balls", percent((ball) => ball.extraType === "noBall"), 0.3, 1],
    ["byes and leg byes", percent((ball) => /bye/i.test(ball.extraType)), 1, 2.5],
    ["wickets", percent((ball) => ball.wicketType), 4.5, 6],
    ["catches", percent((ball) => ball.wicketType === "caught"), 2.5, 3.5],
    ["run outs", percent((ball) => ball.wicketType === "runOut"), 0.3, 0.7],
  ];
  for (const [what, share, low, high] of ranges) {
    assert.ok(share >= low && share <= high, `${what}: ${share}%`);
  }

  // Either batter is equally likely to be run out, with or without a completed run.
  for (const runs of [0, 1]) {
    const runOuts = (player) =>
      percent(
        (ball) =>
          ball.wicketType === "runOut" &&
          (ball.runs ?? 0) === runs &&
          ball.dismissedPlayer === player
      );
    assert.ok(runOuts(A) > 0);
    assert.ok(Math.abs(runOuts(A) - runOuts(B)) < 0.02, `after ${runs}`);
  }
});

test("random balls include every kind, but only those possible at the time", () => {
  const all = kinds(begin());
  for (const kind of ["bat 0", "bat 1", "bat 2", "bat 3", "bat 4", "bat 6", "wide 1", "wide 5",
    "noBall 1", "noBall 5", "bye 1", "legBye 1", "caught 0", "bowled 0", "lbw 0", "stumped 0",
    "stumped 1", "hitWicket 0", "runOut 0", "runOut 1"]) {
    assert.ok(all.has(kind), kind);
  }

  const wickets = (state) => [...kinds(state)].filter((kind) => /^(caught|bowled|lbw|stumped|hit|run)/.test(kind));
  assert.deepEqual(wickets(play(begin(), noBall())).sort(), ["runOut 0", "runOut 1"]);
  // With one run needed, a run out after a completed run would come too late.
  const oneNeeded = kinds(begin({ target: 1 }));
  assert.ok(oneNeeded.has("bat 1") && oneNeeded.has("bat 4") && oneNeeded.has("runOut 0"));
  for (const kind of ["bat 2", "runOut 1", "stumped 1", "wide 2", "noBall 2"]) {
    assert.ok(!oneNeeded.has(kind), kind);
  }
});

test("random innings are complete, add up and look like T20 cricket", () => {
  const total = { runs: 0, wickets: 0 };
  const endings = new Set();
  const INNINGS = 400;
  for (let seed = 0; seed < INNINGS; seed++) {
    // Every second innings chases a target.
    const target = seed % 2 ? 100 + (seed % 100) : null;
    const { state, deliveries } = playInnings(seeded(seed), target);
    endings.add(state.endedBy);

    // Added up again from the records alone, without using the scoring code.
    const add = (list, value) => list.reduce((all, item) => all + value(item), 0);
    const legal = deliveries.filter((d) => d.extraType !== "wide" && d.extraType !== "noBall");
    assert.equal(state.runs, add(deliveries, (d) => d.runs + d.extras));
    assert.equal(state.balls, legal.length);
    assert.equal(state.wickets, deliveries.filter((d) => d.isWicket).length);
    assert.ok(state.balls <= 120 && state.wickets <= 10);
    for (const [id, batter] of Object.entries(state.batting)) {
      const faced = deliveries.filter((d) => d.batter === id);
      assert.equal(batter.runs, add(faced, (d) => d.runs));
      assert.equal(batter.balls, faced.filter((d) => d.extraType !== "wide").length);
    }
    for (const [id, bowler] of Object.entries(state.bowling)) {
      const bowled = deliveries.filter((d) => d.bowler === id);
      const charged = (d) => (["wide", "noBall"].includes(d.extraType) ? d.extras : 0);
      assert.equal(bowler.runs, add(bowled, (d) => d.runs + charged(d)));
      assert.equal(
        bowler.wickets,
        bowled.filter((d) => d.isWicket && d.wicketType !== "runOut").length
      );
      assert.ok(bowler.balls <= 24);
    }
    if (target === null) {
      total.runs += state.runs;
      total.wickets += state.wickets;
    }
  }
  assert.deepEqual([...endings].sort(), ["allOut", "overs", "target"]);
  const [runs, wickets] = [total.runs, total.wickets].map((value) => value / (INNINGS / 2));
  assert.ok(runs > 130 && runs < 190, `average runs ${runs}`);
  assert.ok(wickets > 4 && wickets < 9, `average wickets ${wickets}`);
});

// ---- Fitting in with the rest of the app ----

test("the Delivery model keeps every field of a delivery", async () => {
  const seen = new Set();
  for (let seed = 0; seed < 5; seed++) {
    for (const [index, delivery] of playInnings(seeded(seed)).deliveries.entries()) {
      // The simulator adds these three. The engine does not know about them.
      const place = { match: "c".repeat(24), innings: "d".repeat(24), sequence: index + 1 };
      const doc = new Delivery({ ...place, ...delivery });
      await doc.validate();
      const saved = doc.toObject();
      for (const [field, value] of Object.entries({ ...place, ...delivery })) {
        assert.ok(Object.hasOwn(saved, field), `${field} was lost`);
        assert.equal(String(saved[field]), String(value), field);
      }
      seen.add(delivery.wicketType ?? delivery.extraType);
    }
  }
  assert.ok(seen.has("wide") && seen.has("caught") && seen.has(null));
});

test("the Innings model keeps who is playing after every ball", async () => {
  const teams = { match: "c".repeat(24), battingTeam: "d".repeat(24), bowlingTeam: "e".repeat(24) };
  const FIELDS = ["battingOrder", "bowlers", "striker", "nonStriker", "bowler", "freeHit",
    "runs", "wickets", "balls", "extras", "status"];
  const endings = new Set();
  const check = async (state) => {
    const values = Object.fromEntries(FIELDS.map((field) => [field, state[field]]));
    const doc = new Innings({ ...teams, inningsNumber: 1, ...values });
    await doc.validate();
    const saved = JSON.parse(JSON.stringify(doc));
    for (const field of FIELDS) assert.deepEqual(saved[field], state[field], field);
    endings.add(state.endedBy);
  };
  for (const [seed, target] of [[0, null], [1, 120], [2, 300]]) {
    const random = seeded(seed);
    let state = startInnings({ battingOrder: BATTERS, bowlers: BOWLERS, target });
    await check(state);
    while (state.status === "in_progress") {
      if (state.bowler === null) state = startOver(state, randomBowler(state, random));
      state = playBall(state, randomBall(state, random)).state;
      await check(state);
    }
  }
  // All out as well, where one batter's place is empty.
  let state = begin();
  while (state.status === "in_progress") {
    if (state.bowler === null) state = startOver(state, Y);
    state = play(state, out("bowled", state.striker));
  }
  assert.equal(state.striker, null);
  await check(state);
  assert.ok(["target", "allOut"].every((ending) => endings.has(ending)));
});

// Runs a simulator file by itself, in a place without files, network, timers, process
// settings, clock or Math.random. It may load only "./scoring", and only from
// randomBall.js. Using anything else is an error. "extra" is added to the start of the
// file, and "inside" to the start of the functions that are used for every ball.
const loadAlone = (name, extra = "", inside = "") => {
  const context = vm.createContext({});
  vm.runInContext(
    "delete Math.random; for (const name of ['Date', 'Temporal', 'Intl']) delete globalThis[name];",
    context
  );
  const allowed = name === "randomBall" ? ["./scoring"] : [];
  const load = (wanted) => {
    if (!allowed.includes(wanted)) throw new Error(`${name}.js must not load ${wanted}`);
    return loadAlone(wanted.slice(2));
  };
  const source = fs
    .readFileSync(require.resolve(`../simulator/${name}`), "utf8")
    .replace(/^const (playBall|randomBall) = .*\{$/m, (line) => `${line} ${inside}`);
  const module = { exports: {} };
  const parts = ["module", "exports", "require"];
  vm.compileFunction(`${extra}\n${source}`, parts, { parsingContext: context })(module, module.exports, load);
  return module.exports;
};
const playAlone = (engine, generator, seed) => {
  const random = seeded(seed);
  let state = engine.startInnings({ battingOrder: BATTERS, bowlers: BOWLERS.slice(0, 5) });
  while (state.status === "in_progress") {
    if (state.bowler === null) state = engine.startOver(state, generator.randomBowler(state, random));
    state = engine.playBall(state, generator.randomBall(state, random)).state;
  }
  return state;
};

test("the simulator files use no files, network, database, clock or hidden randomness", () => {
  // Whole innings work without any of them, and give the usual result.
  for (let seed = 0; seed < 10; seed++) {
    const alone = playAlone(loadAlone("scoring"), loadAlone("randomBall"), seed);
    assert.deepEqual(JSON.parse(JSON.stringify(alone)), playInnings(seeded(seed)).state);
  }

  // The check itself works: each of these is noticed, wherever it is used.
  const forbidden = [
    'require("node:fs");',
    'require("node:http");',
    'require("mongoose");',
    'require("../models/Delivery");',
    'fetch("http://127.0.0.1");',
    "Date.now();",
    "new Date();",
    "performance.now();",
    "Math.random();",
    "crypto.randomUUID();",
    "process.env.PORT;",
    "setTimeout(() => {}, 0);",
  ];
  const reason = /must not load|is not defined|is not a function/;
  for (const code of forbidden) {
    for (const name of ["scoring", "randomBall"]) {
      assert.throws(() => loadAlone(name, code), reason, `${name}: ${code}`);
      const files = { scoring: loadAlone("scoring"), randomBall: loadAlone("randomBall") };
      files[name] = loadAlone(name, "", code);
      assert.throws(() => playAlone(files.scoring, files.randomBall, 1), reason, `${name}: ${code}`);
    }
  }
});
