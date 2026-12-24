const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const { fakeTransactions } = fakeCollection;
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const mongoose = require("mongoose");
const matchRoutes = require("../routes/matchRoutes");
const errorHandler = require("../middleware/errorHandler");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");
const { DEMO_TEAMS } = require("../simulator/demoData");
const { playTurn } = require("../simulator/playTurn");

const { ObjectId } = mongoose.Types;
const MODELS = [Team, Player, Match, Innings, Delivery, Commentary, Simulation];
const [COMETS, ROCKETS] = DEMO_TEAMS;
const HIDDEN = { createdAt: new Date(), updatedAt: new Date(), __v: 0, notes: "private" };

// ---- The pretend database ----

let docs;
let queries;
let reads; // every read, as [model, chosen fields]
let logged;
const realConsoleError = console.error;

const connect = (Model) => {
  const name = Model.modelName;
  const uniqueKeys = Model.schema
    .indexes()
    .filter(([, { unique }]) => unique)
    .map(([key]) => Object.keys(key));
  queries[name] = fakeCollection(Model, docs[name], { uniqueKeys });
  for (const method of ["find", "findOne", "countDocuments"]) {
    const original = Model.collection[method];
    Model.collection[method] = (filter, options) => {
      reads.push([name, Object.keys(options?.projection ?? {}).sort()]);
      return original(filter, options);
    };
  }
};
const writes = () => Object.values(queries).flatMap((list) => list.writes);

const app = express();
app.use("/api/matches", matchRoutes);
app.use(errorHandler);
let server;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.after(() => server.close());
test.beforeEach(() => {
  docs = Object.fromEntries(MODELS.map(({ modelName }) => [modelName, []]));
  docs.Team = DEMO_TEAMS.map(({ record }) => ({ ...new Team(record).toObject(), ...HIDDEN }));
  docs.Player = DEMO_TEAMS.flatMap(({ players }) =>
    players.map((player) => ({ ...new Player(player).toObject(), ...HIDDEN }))
  );
  docs.Simulation = [{ _id: "demo", match: null, nextBallAt: new Date(0), turn: 0, ...HIDDEN }];
  queries = {};
  reads = [];
  for (const Model of MODELS) connect(Model);
  logged = [];
  console.error = (...args) => logged.push(args.join(" "));
});
test.afterEach(() => {
  console.error = realConsoleError;
});

const get = async (path) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/matches${path}`);
  return [response.status, await response.json()];
};
const SERVER_ERROR = [500, { message: "Something went wrong. Please try again later." }];
const getScore = async ({ _id }) => {
  const [status, body] = await get(`/${_id}/score`);
  assert.equal(status, 200);
  return body;
};

// ---- Example records ----

const id = (text) => new ObjectId(text);
const addMatch = (values = {}) => {
  const match = {
    _id: newId(),
    team1: id(COMETS.record._id),
    team2: id(ROCKETS.record._id),
    format: "T20",
    venue: "Demo Oval",
    startTime: new Date("2026-12-24T10:00:00Z"),
    status: "live",
    tossWinner: id(COMETS.record._id),
    tossDecision: "bat",
    currentInnings: 1,
    result: "",
    isSimulated: true,
    isDemo: true,
    deliveryCount: 9,
    ...HIDDEN,
    ...values,
  };
  docs.Match.push(match);
  return match;
};
const batter = (team, place) => id(team.record.players[place - 1]);
const addInnings = (match, inningsNumber, values = {}) => {
  const [batting, bowling] = inningsNumber === 1 ? [COMETS, ROCKETS] : [ROCKETS, COMETS];
  const innings = {
    _id: newId(),
    match: match._id,
    inningsNumber,
    battingTeam: id(batting.record._id),
    bowlingTeam: id(bowling.record._id),
    runs: 12,
    wickets: 1,
    overs: 1.2,
    balls: 8,
    extras: { wides: 1, noBalls: 0, byes: 2, legByes: 0 },
    status: "in_progress",
    battingOrder: batting.record.players.map(id),
    bowlers: bowling.record.players.slice(5).map(id),
    striker: batter(batting, 1),
    nonStriker: batter(batting, 3),
    bowler: batter(bowling, 8),
    freeHit: false,
    ...HIDDEN,
    ...values,
  };
  docs.Innings.push(innings);
  return innings;
};
const ALL_BOWLED = { status: "completed", overs: 20, balls: 120, bowler: null };
const FINISHED = { ...ALL_BOWLED, runs: 151, wickets: 7 };

const summary = ({ record }) => ({
  _id: record._id,
  name: record.name,
  shortName: record.shortName,
  logo: "",
});
const person = (team, place) => {
  const { _id, name } = team.players[place - 1];
  return { _id, name };
};
const shown = (match, values = {}) => ({
  _id: String(match._id),
  team1: summary(COMETS),
  team2: summary(ROCKETS),
  format: "T20",
  venue: "Demo Oval",
  startTime: "2026-12-24T10:00:00.000Z",
  status: "live",
  tossWinner: COMETS.record._id,
  tossDecision: "bat",
  currentInnings: 1,
  result: "",
  isSimulated: true,
  ...values,
});

// ---- The demo match ----

const NO_DEMO = [404, { message: "There is no demo match" }];
const pointTo = (match) => {
  docs.Simulation[0].match = match;
};

test("GET /demo returns the simulator's match, as GET /:id does", async () => {
  addMatch({ venue: "Another demo match" });
  const match = addMatch();
  pointTo(match._id);
  assert.deepEqual(await get("/demo"), [200, { match: shown(match) }]);
  assert.deepEqual(await get("/demo"), await get(`/${match._id}`));

  Object.assign(match, { status: "completed", currentInnings: 2, result: "Match tied" });
  const [, body] = await get("/demo");
  assert.deepEqual([body.match.status, body.match.result], ["completed", "Match tied"]);

  docs.Team.splice(0, 1); // a team that was deleted is null, as in GET /:id
  assert.equal((await get("/demo"))[1].match.team1, null);
});

test("GET /demo gives a 404 if there is no valid demo match", async () => {
  const match = addMatch();
  const ordinary = addMatch({ isDemo: false });
  const old = addMatch();
  delete old.isDemo;
  const cases = {
    "no match yet": null,
    "a deleted match": newId(),
    "an ordinary match": ordinary._id,
    "a match from before isDemo existed": old._id,
    "a match whose isDemo is text": addMatch({ isDemo: "true" })._id,
    "text that is no ID": "hunter22",
    "an ID saved as text": String(match._id),
    "a number": 42,
    "an object": { $ne: null },
    "a list": [match._id],
    "nothing": undefined,
  };
  for (const [name, value] of Object.entries(cases)) {
    pointTo(value);
    assert.deepEqual(await get("/demo"), NO_DEMO, name);
  }
  docs.Simulation.splice(0);
  assert.deepEqual(await get("/demo"), NO_DEMO);
  assert.deepEqual([logged, writes()], [[], []]);
});

// ---- The score ----

test("GET /:id/score returns the stored score and who is playing", async () => {
  const match = addMatch();
  addInnings(match, 1);
  addInnings(addMatch(), 1, { runs: 99 }); // of another match
  assert.deepEqual(await getScore(match), {
    match: shown(match),
    innings: [
      {
        inningsNumber: 1,
        battingTeam: COMETS.record._id,
        bowlingTeam: ROCKETS.record._id,
        runs: 12,
        wickets: 1,
        overs: 1.2,
        balls: 8,
        extras: { wides: 1, noBalls: 0, byes: 2, legByes: 0 },
        status: "in_progress",
      },
    ],
    current: {
      inningsNumber: 1,
      striker: person(COMETS, 1),
      nonStriker: person(COMETS, 3),
      bowler: person(ROCKETS, 8),
      freeHit: false,
      target: null,
    },
    lastSequence: 9,
  });
});

test("a match without innings has an empty score", async () => {
  const upcoming = { status: "upcoming", currentInnings: 0, deliveryCount: 0 };
  const match = addMatch({ ...upcoming, tossWinner: null, tossDecision: null, isDemo: false });
  const old = addMatch({ status: "upcoming" }); // from before most fields existed
  const newer = ["currentInnings", "deliveryCount", "isDemo", "isSimulated"];
  for (const field of newer) delete old[field];
  for (const { _id } of [match, old]) {
    const score = await getScore({ _id });
    assert.deepEqual([score.innings, score.current, score.lastSequence], [[], null, 0]);
    assert.deepEqual([score.match.currentInnings, score.match.isSimulated], [0, true]);
  }
});

test("the second innings has a target, and the innings are in order", async () => {
  const match = addMatch({ currentInnings: 2, deliveryCount: 175 });
  addInnings(match, 2, { freeHit: true });
  addInnings(match, 1, FINISHED); // saved in the opposite order
  const { innings, current, lastSequence } = await getScore(match);
  assert.deepEqual(innings.map(({ inningsNumber, runs }) => [inningsNumber, runs]), [
    [1, 151],
    [2, 12],
  ]);
  assert.deepEqual(current, {
    inningsNumber: 2,
    striker: person(ROCKETS, 1),
    nonStriker: person(ROCKETS, 3),
    bowler: person(COMETS, 8),
    freeHit: true,
    target: 152,
  });
  assert.equal(lastSequence, 175);
});

test("there is a target only if it is certain", async () => {
  const targetOf = async (matchValues, firstValues) => {
    const match = addMatch({ currentInnings: 2, ...matchValues });
    if (firstValues) addInnings(match, 1, { ...FINISHED, ...firstValues });
    addInnings(match, 2);
    if (match.currentInnings === 3) addInnings(match, 3);
    return (await getScore(match)).current.target;
  };
  assert.equal(await targetOf({}, {}), 152);
  assert.equal(await targetOf({ format: "ODI" }, { runs: 0 }), 1);
  assert.equal(await targetOf({ status: "completed" }, {}), 152);
  assert.equal(await targetOf({ format: "Test" }, {}), null);
  assert.equal(await targetOf({ currentInnings: 3 }, {}), null);
  assert.equal(await targetOf({}, { status: "in_progress" }), null);
  for (const runs of ["151", -5, 1.5, NaN, Infinity, null, undefined]) {
    assert.equal(await targetOf({}, { runs }), null, `${runs}`);
  }
  assert.equal(await targetOf({}, null), null); // the first innings is missing
});

test("players who are null stay null: between overs, and after the last wicket", async () => {
  const match = addMatch();
  const innings = addInnings(match, 1, { bowler: null });
  const { current } = await getScore(match);
  assert.deepEqual([current.striker, current.bowler], [person(COMETS, 1), null]);

  const allOut = { status: "completed", wickets: 10, bowler: null };
  Object.assign(innings, allOut, { striker: null });
  assert.deepEqual((await getScore(match)).current.striker, null);
  assert.deepEqual((await getScore(match)).current.nonStriker, person(COMETS, 3));
  Object.assign(innings, { striker: innings.nonStriker, nonStriker: null });
  assert.deepEqual((await getScore(match)).current.nonStriker, null);

  innings.striker = null;
  reads = [];
  const empty = (await getScore(match)).current;
  assert.deepEqual([empty.striker, empty.nonStriker, empty.bowler], [null, null, null]);
  assert.ok(!reads.some(([name]) => name === "Player")); // nobody to look up
});

test("a completed match keeps its last state", async () => {
  const match = addMatch({
    status: "completed",
    currentInnings: 2,
    deliveryCount: 245,
    result: "Demo Rockets won by 4 wickets",
  });
  addInnings(match, 1, FINISHED);
  addInnings(match, 2, { status: "completed", runs: 152, wickets: 6 });
  const score = await getScore(match);
  assert.equal(score.match.result, "Demo Rockets won by 4 wickets");
  assert.deepEqual(score.innings.map(({ status }) => status), ["completed", "completed"]);
  assert.deepEqual([score.current.target, score.lastSequence], [152, 245]);
});

test("missing or damaged values are null, and nothing crashes", async () => {
  const match = addMatch();
  const innings = addInnings(match, 1, {
    runs: "twelve",
    wickets: NaN,
    overs: null,
    extras: { wides: 1 },
    status: "hunter22",
    battingTeam: "hunter22",
    striker: "hunter22",
    nonStriker: newId(), // a player who was deleted
    freeHit: "yes",
  });
  delete innings.balls;
  const { innings: [shownInnings], current } = await getScore(match);
  assert.deepEqual(shownInnings, {
    inningsNumber: 1,
    battingTeam: null,
    bowlingTeam: ROCKETS.record._id,
    runs: null,
    wickets: null,
    overs: null,
    balls: null,
    extras: { wides: 1, noBalls: null, byes: null, legByes: null },
    status: null,
  });
  assert.deepEqual([current.striker, current.freeHit], [null, false]);
  assert.deepEqual(current.nonStriker, { _id: String(innings.nonStriker), name: null });

  delete innings.extras;
  assert.equal((await getScore(match)).innings[0].extras.wides, null);
  match.currentInnings = 2; // but there is no second innings
  assert.equal((await getScore(match)).current, null);
});

test("two first innings give no target", async () => {
  const match = addMatch({ currentInnings: 2 });
  addInnings(match, 1, { ...FINISHED, runs: 100 });
  const other = addInnings(match, 1, FINISHED);
  addInnings(match, 2);
  const { innings, current } = await getScore(match);
  assert.deepEqual(innings.map(({ inningsNumber }) => inningsNumber), [1, 1, 2]);
  assert.deepEqual([current.inningsNumber, current.target], [2, null]);

  Object.assign(other, { status: "in_progress", runs: null }); // damaged, but still a second one
  assert.equal((await getScore(match)).current.target, null);
  other.match = newId(); // now it belongs to another match
  assert.equal((await getScore(match)).current.target, 101);
});

test("two records of the current innings give no current innings", async () => {
  // The last case is a second innings that started after the match was read.
  for (const [inningsNumber, currentInnings] of [[1, 1], [2, 2], [2, 1]]) {
    const match = addMatch({ currentInnings });
    if (inningsNumber === 2) addInnings(match, 1, FINISHED);
    addInnings(match, inningsNumber, { runs: 10 });
    const other = addInnings(match, inningsNumber, { runs: 99, striker: batter(COMETS, 5) });
    for (const order of ["saved first", "saved last"]) {
      reads = [];
      const { innings, current, lastSequence } = await getScore(match);
      assert.equal(current, null, order);
      const runs = innings.filter((shown) => shown.inningsNumber === inningsNumber);
      assert.deepEqual(runs.map((shown) => shown.runs).sort(), [10, 99]); // both are still listed
      assert.equal(innings.length, inningsNumber + 1);
      assert.equal(lastSequence, 9);
      assert.ok(!reads.some(([name]) => name === "Player"));
      docs.Innings.reverse();
    }
    other.match = newId(); // now it belongs to another match
    const { current } = await getScore(match);
    assert.equal(current.inningsNumber, inningsNumber);
    assert.equal(current.target, inningsNumber === 2 ? 152 : null);
  }
});

test("a damaged inningsNumber is null, and that innings is never the current one", async () => {
  const values = ["one", "2", 0, -1, 5, 1.5, NaN, null, undefined, [2], { password: "hunter22" }];
  for (const value of values) {
    const match = addMatch({ currentInnings: 2 });
    addInnings(match, 1, FINISHED);
    addInnings(match, 2, { inningsNumber: value, runs: 77 });
    const score = await getScore(match);
    const damaged = score.innings.find(({ runs }) => runs === 77);
    assert.equal(damaged.inningsNumber, null, `${value}`);
    assert.equal(score.current, null, `${value}`);
    assert.doesNotMatch(JSON.stringify(score), /hunter22/);

    match.currentInnings = value; // both are damaged in the same way
    assert.ok([undefined, 1].includes((await getScore(match)).current?.inningsNumber), `${value}`);
  }
});

test("innings values outside the model's limits are null", async () => {
  const match = addMatch();
  const innings = addInnings(match, 1);
  const good = (await getScore(match)).innings[0];
  const cases = {
    runs: [[0, 1, 400], [-5, 1.5, "12", Infinity, true, { a: 1 }]],
    wickets: [[0, 10], [-1, 11, 2.5, "3"]],
    balls: [[0, 120], [-1, 7.5, "8"]],
    overs: [[0, 0.5, 8.3, 19.3, 20], [-1, 1.6, 1.9, 1.25, "1.2", NaN, Infinity]],
  };
  for (const [field, [allowed, refused]] of Object.entries(cases)) {
    const original = innings[field];
    for (const [values, isAllowed] of [[allowed, true], [refused, false]]) {
      for (const value of values) {
        innings[field] = value;
        const expected = { ...good, [field]: isAllowed ? value : null };
        assert.deepEqual((await getScore(match)).innings[0], expected, `${field} ${value}`);
      }
    }
    innings[field] = original;
  }
  innings.extras = { wides: -1, noBalls: 1.5, byes: "2", legByes: 3 };
  const extras = { wides: null, noBalls: null, byes: null, legByes: 3 };
  assert.deepEqual((await getScore(match)).innings[0].extras, extras);
});

test("a damaged deliveryCount gives a safe 500, and is never shown as 0", async () => {
  const numbers = [-1, -5, 1.5, NaN, Infinity];
  const texts = ["abc hunter22", "", "0", "12", " 7 ", "1e2", "0x10"];
  // Mongoose would turn most of these, and the numbers in the texts, into numbers.
  const others = [true, false, null, new Date(0), new Date(5), [], [7], { a: 1 }];
  others.push(mongoose.Types.Decimal128.fromString("9"));
  for (const isDemo of [true, false]) {
    for (const value of [...numbers, ...texts, ...others]) {
      const match = addMatch({ isDemo, deliveryCount: value });
      addInnings(match, 1);
      logged = [];
      assert.deepEqual(await get(`/${match._id}/score`), SERVER_ERROR, `${isDemo} ${value}`);
      assert.equal(logged.length, 1);
      assert.doesNotMatch(logged[0], /hunter22|damaged/);
    }
    assert.equal((await getScore(addMatch({ isDemo, deliveryCount: 0 }))).lastSequence, 0);
  }
  assert.equal(queries.Innings.length, 2); // only for the two good ones
});

test("a missing deliveryCount is 0 in an ordinary match, but damage in a demo match", async () => {
  const match = addMatch();
  addInnings(match, 1);
  delete match.deliveryCount;
  assert.deepEqual(await get(`/${match._id}/score`), SERVER_ERROR);
  match.isDemo = false;
  assert.equal((await getScore(match)).lastSequence, 0);
  delete match.isDemo; // saved before either field existed
  assert.equal((await getScore(match)).lastSequence, 0);
});

test("the score shows the match exactly as GET /:id does", async () => {
  const old = addMatch({ isDemo: false });
  const newer = ["currentInnings", "deliveryCount", "isDemo", "isSimulated", "result"];
  for (const field of [...newer, "tossWinner", "tossDecision"]) delete old[field];
  const matches = [
    addMatch(),
    old,
    addMatch({ team1: newId() }), // a team that was deleted
    addMatch({ tossWinner: null, tossDecision: null, isSimulated: false }),
    addMatch({ team2: "damaged", venue: { a: 1 }, startTime: "damaged" }),
  ];
  for (const [index, { _id }] of matches.entries()) {
    const [, { match }] = await get(`/${_id}`);
    assert.deepEqual((await getScore({ _id })).match, match, `match ${index}`);
  }
});

test("GET /:id/score rejects malformed and unknown IDs", async () => {
  for (const bad of ["abc", "123", "demo", "%7B%7D"]) {
    const errors = { _id: "Invalid ID" };
    assert.deepEqual(await get(`/${bad}/score`), [400, { message: "Invalid ID", errors }], bad);
  }
  assert.deepEqual(await get(`/${newId()}/score`), [404, { message: "Match not found" }]);
  assert.equal(queries.Innings.length, 0);
});

// ---- Both ----

test("only the needed fields and collections are read, and nothing is written", async () => {
  const match = addMatch();
  addInnings(match, 1);
  pointTo(match._id);
  const team = ["Team", ["logo", "name", "shortName"]];
  const matchFields = [
    ...["currentInnings", "deliveryCount", "format", "isSimulated", "result", "startTime"],
    ...["status", "team1", "team2", "tossDecision", "tossWinner", "venue"],
  ];
  const withoutId = () =>
    reads.map(([name, fields]) => [name, fields.filter((field) => field !== "_id")]);

  await getScore(match);
  assert.deepEqual(withoutId(), [
    ["Match", [...matchFields, "isDemo"].sort()],
    team,
    team,
    [
      "Innings",
      [
        ...["balls", "battingTeam", "bowler", "bowlingTeam", "extras", "freeHit"],
        ...["inningsNumber", "nonStriker", "overs", "runs", "status", "striker", "wickets"],
      ],
    ],
    ["Player", ["name"]],
  ]);

  reads = [];
  await get("/demo");
  assert.deepEqual(withoutId(), [["Simulation", ["match"]], ["Match", matchFields], team, team]);
  assert.deepEqual(writes(), []);
});

test("database failures return a safe 500", async () => {
  const match = addMatch();
  addInnings(match, 1);
  pointTo(match._id);
  const fail = async () => {
    throw new Error("Lost mongodb://admin:hunter22@shard-00.abc.mongodb.net");
  };
  const paths = {
    "/demo": [Simulation, Match, Team],
    [`/${match._id}/score`]: [Match, Team, Innings, Player],
  };
  for (const [path, models] of Object.entries(paths)) {
    for (const Model of models) {
      Model.collection.find = () => ({ toArray: fail });
      Model.collection.findOne = fail;
      assert.deepEqual(await get(path), SERVER_ERROR, `${path} ${Model.modelName}`);
      connect(Model);
      assert.equal((await get(path))[0], 200);
    }
  }
  assert.equal(logged.length, 7);
  assert.doesNotMatch(logged.join(), /Lost|hunter22|mongodb\.net/);
});

// Returns a function that plays the next ball. The same match is played every time.
const startSimulator = () => {
  fakeTransactions();
  let time = Date.now();
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  return () => {
    time += 2500;
    return playTurn({ clock: () => time, random });
  };
};

test("a ball saved between the two reads never shows the old innings as current", async () => {
  const playBall = startSimulator();
  let turn = await playBall();

  // Plays one ball after the match was read, and just before its innings are read.
  let isWaiting = false;
  const { find } = Innings.collection;
  Innings.collection.find = (filter, options) => {
    if (!isWaiting || options?.session) return find(filter, options);
    isWaiting = false;
    return {
      toArray: async () => {
        turn = await playBall();
        return find(filter, options).toArray();
      },
    };
  };

  const changes = [];
  while (!turn.isMatchOver) {
    isWaiting = true;
    const { match, innings, current, lastSequence } = await getScore({ _id: turn.match });
    assert.equal(isWaiting, false);
    assert.equal(lastSequence, turn.sequence - 1); // so the page knows to ask again
    const newest = innings.at(-1);
    assert.equal(current.inningsNumber, newest.inningsNumber);
    assert.equal(current.target, newest.inningsNumber === 2 ? innings[0].runs + 1 : null);
    if (match.currentInnings === newest.inningsNumber) continue;
    changes.push([match.currentInnings, current.inningsNumber, newest.status, newest.balls]);
    const { battingOrder } = docs.Innings[1];
    assert.equal(current.striker._id, String(battingOrder[0]));
  }
  assert.deepEqual(changes, [[1, 2, "in_progress", 0]]); // the innings break, once
});

test("the score is right after every ball of a match played by the simulator", async () => {
  const playBall = startSimulator();
  const seen = { betweenOvers: 0, chasing: 0 };
  for (let turn; !turn?.isMatchOver; ) {
    turn = await playBall();
    queries.Delivery.length = 0;
    const { match, innings, current, lastSequence } = await getScore({ _id: turn.match });
    assert.equal(queries.Delivery.length, 0);
    assert.equal(lastSequence, turn.sequence);
    assert.equal(lastSequence, docs.Delivery.length);
    assert.equal(match._id, (await get("/demo"))[1].match._id);

    // Added up here from the deliveries, without the scoring engine.
    assert.equal(innings.length, docs.Innings.length);
    for (const { inningsNumber, runs, wickets, balls } of innings) {
      const { _id } = docs.Innings.find((saved) => saved.inningsNumber === inningsNumber);
      const own = docs.Delivery.filter((ball) => ball.innings.equals(_id));
      assert.equal(runs, own.reduce((sum, ball) => sum + ball.runs + ball.extras, 0));
      assert.equal(wickets, own.filter((ball) => ball.isWicket).length);
      assert.equal(balls, own.filter((ball) => ball.isLegalDelivery).length);
    }
    assert.equal(current.inningsNumber, match.currentInnings);
    assert.equal(current.target, match.currentInnings === 2 ? innings[0].runs + 1 : null);
    if (current.bowler === null) seen.betweenOvers++;
    if (current.target) seen.chasing++;
  }
  assert.ok(seen.betweenOvers > 20 && seen.chasing > 20, JSON.stringify(seen));
  const [, { match }] = await get("/demo");
  assert.equal(match.status, "completed");
  assert.match(match.result, /won by|tied/);
});
