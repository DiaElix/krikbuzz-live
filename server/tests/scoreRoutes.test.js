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
let reads; // every read, as [model, chosen fields, limit]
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
      reads.push([name, Object.keys(options?.projection ?? {}).sort(), options?.limit]);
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
  const innings = addInnings(match, 1);
  addInnings(addMatch(), 1, { runs: 99 }); // of another match
  assert.deepEqual(await getScore(match), {
    match: shown(match),
    innings: [
      {
        inningsId: String(innings._id),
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
    inningsId: String(innings._id),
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

test("a damaged innings ID is null, and the rest of the innings is still shown", async () => {
  const match = addMatch();
  const innings = addInnings(match, 1);
  const good = await getScore(match);
  const text = String(innings._id); // looks right, but deliveries do not refer to a text
  for (const value of [text, "hunter22", "", 42, true, null, undefined, { password: "hunter22" }]) {
    innings._id = value;
    const expected = { ...good, innings: [{ ...good.innings[0], inningsId: null }] };
    assert.deepEqual(await getScore(match), expected, `${value}`);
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
  for (const bad of ["abc", "123", "Demo", "%7B%7D"]) {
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

test("every delivery belongs to exactly one innings of the score", async () => {
  const playBall = startSimulator();
  let turn;
  while (!turn?.isMatchOver) turn = await playBall();
  const { innings, lastSequence } = await getScore({ _id: turn.match });
  assert.deepEqual(innings.map(({ inningsNumber }) => inningsNumber), [1, 2]);

  const squads = new Map(DEMO_TEAMS.map(({ record }) => [record._id, record.players]));
  const balls = { 1: 0, 2: 0 };
  for (let after = 0, hasMore = true; hasMore; ) {
    const [status, page] = await get(`/${turn.match}/deliveries?after=${after}&limit=100`);
    assert.equal(status, 200);
    for (const { sequence, inningsId, batter: batterId, bowler } of page.deliveries) {
      const own = innings.filter((shown) => shown.inningsId === inningsId);
      assert.equal(own.length, 1, `ball ${sequence}`);
      const [{ inningsNumber, battingTeam, bowlingTeam }] = own;
      const saved = docs.Delivery.find((ball) => ball.sequence === sequence);
      const stored = docs.Innings.find(({ _id }) => _id.equals(saved.innings));
      assert.equal(inningsNumber, stored.inningsNumber, `ball ${sequence}`);
      // The players show the same, without any innings ID.
      assert.ok(squads.get(battingTeam).includes(batterId), `ball ${sequence}`);
      assert.ok(squads.get(bowlingTeam).includes(bowler), `ball ${sequence}`);
      balls[inningsNumber]++;
    }
    ({ nextAfter: after, hasMore } = page);
  }
  assert.equal(balls[1] + balls[2], lastSequence);
  assert.ok(balls[1] > 0 && balls[2] > 0, JSON.stringify(balls));
});

// ---- Pages of deliveries and commentary ----

const PAGES = ["deliveries", "commentary"];
const getPage = async ({ _id }, path) => {
  const [status, body] = await get(`/${_id}/${path}`);
  assert.equal(status, 200, path);
  return body;
};
const isDamaged = async ({ _id }, path) => {
  logged = [];
  const [status, body] = await get(`/${_id}/${path}`);
  if (status === 200) return false;
  assert.deepEqual([status, body], SERVER_ERROR, path);
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], /hunter22|ball|record|sequence/);
  return true;
};
const numbersOf = (list) => list.map(({ sequence }) => sequence);
const upTo = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

// A match with this many balls, one text for each, and one about the toss.
const addBalls = (count, values = {}) => {
  const match = addMatch({ deliveryCount: count, ...values });
  const innings = newId();
  const addText = (sequence, text, more) =>
    docs.Commentary.push({
      _id: newId(),
      match: match._id,
      innings,
      delivery: null,
      sequence,
      overNumber: 0,
      ballNumber: sequence,
      text,
      eventType: "normal",
      ...HIDDEN,
      ...more,
    });
  addText(0, "Demo Comets won the toss and chose to bat.");
  for (const sequence of upTo(1, count)) {
    docs.Delivery.push({
      _id: newId(),
      match: match._id,
      innings,
      sequence,
      overNumber: 0,
      ballNumber: sequence,
      batter: batter(COMETS, 1),
      nonStriker: batter(COMETS, 2),
      bowler: batter(ROCKETS, 8),
      runs: 1,
      extras: 0,
      extraType: null,
      isWicket: false,
      wicketType: null,
      dismissedPlayer: null,
      isLegalDelivery: true,
      commentary: "private",
      ...HIDDEN,
    });
    addText(sequence, `Ball ${sequence}`);
  }
  return { match, addText };
};
const recordOf = (name, match, number) =>
  docs[name].find((doc) => doc.match === match._id && doc.sequence === number);

test("a delivery and a text show only their public fields", async () => {
  const { match } = addBalls(3);
  Object.assign(recordOf("Delivery", match, 2), {
    ...{ runs: 0, extras: 1, extraType: "wide", isLegalDelivery: false },
    ...{ isWicket: true, wicketType: "stumped", dismissedPlayer: batter(COMETS, 1) },
  });
  const { innings } = docs.Delivery[0];
  assert.deepEqual(await getPage(match, "deliveries?after=1&limit=1"), {
    deliveries: [
      {
        sequence: 2,
        inningsId: String(innings),
        overNumber: 0,
        ballNumber: 2,
        batter: person(COMETS, 1)._id,
        nonStriker: person(COMETS, 2)._id,
        bowler: person(ROCKETS, 8)._id,
        runs: 0,
        extras: 1,
        extraType: "wide",
        isWicket: true,
        wicketType: "stumped",
        dismissedPlayer: person(COMETS, 1)._id,
        isLegalDelivery: false,
      },
    ],
    limit: 1,
    lastSequence: 3,
    nextAfter: 2,
    hasMore: true,
  });
  assert.deepEqual(await getPage(match, "commentary?after=1&limit=1"), {
    commentary: [
      {
        _id: String(recordOf("Commentary", match, 2)._id),
        sequence: 2,
        overNumber: 0,
        ballNumber: 2,
        eventType: "normal",
        text: "Ball 2",
      },
    ],
    limit: 1,
    lastSequence: 3,
    nextAfter: 2,
    nextBefore: 2,
  });
});

test("deliveries come in pages, oldest first", async () => {
  addBalls(30); // of another match
  const { match } = addBalls(45);
  docs.Delivery.reverse(); // stored in the opposite order
  const cases = {
    "": [upTo(1, 20), 20, true],
    "?after=0&limit=20": [upTo(1, 20), 20, true],
    "?after=20": [upTo(21, 40), 40, true],
    "?after=40": [upTo(41, 45), 45, false],
    "?after=25": [upTo(26, 45), 45, false], // exactly full, and nothing after it
    "?after=24": [upTo(25, 44), 44, true],
    "?after=44&limit=1": [[45], 45, false],
    "?after=45": [[], 45, false],
    "?after=46": [[], 45, false], // after the last ball: nextAfter leads back to it
    "?after=1000000": [[], 45, false],
    "?limit=100": [upTo(1, 45), 45, false],
  };
  for (const [query, expected] of Object.entries(cases)) {
    const body = await getPage(match, `deliveries${query}`);
    const { deliveries, nextAfter, hasMore, lastSequence } = body;
    assert.deepEqual([numbersOf(deliveries), nextAfter, hasMore], expected, query);
    assert.equal(lastSequence, 45);
  }
});

test("commentary shows the newest balls first, and older or newer ones on request", async () => {
  addBalls(30); // of another match
  const { match } = addBalls(45);
  docs.Commentary.reverse();
  const cases = {
    "": [upTo(26, 45), 45, 26],
    "?before=26": [upTo(6, 25), 25, 6],
    "?before=6": [upTo(0, 5), 5, null],
    "?before=1": [[0], 0, null],
    "?before=21": [upTo(1, 20), 20, 1], // only the toss is left
    "?before=20": [upTo(0, 19), 19, null],
    "?before=46": [upTo(26, 45), 45, 26],
    "?before=1000000": [upTo(26, 45), 45, 26],
    "?after=0": [upTo(1, 20), 20, 1],
    "?after=43": [[44, 45], 45, 44],
    "?after=45": [[], 45, 46],
    "?after=99": [[], 45, 46],
    "?limit=100": [upTo(0, 45), 45, null],
    "?limit=46": [upTo(0, 45), 45, null],
    "?limit=45": [upTo(1, 45), 45, 1],
  };
  for (const [query, expected] of Object.entries(cases)) {
    const body = await getPage(match, `commentary${query}`);
    const { commentary, nextAfter, nextBefore, lastSequence } = body;
    assert.deepEqual([numbersOf(commentary), nextAfter, nextBefore], expected, query);
    assert.equal(lastSequence, 45);
  }
});

test("all texts of a ball stay together, in the order they were saved", async () => {
  const { match, addText } = addBalls(6);
  addText(3, "Innings break", { eventType: "inningsBreak" });
  addText(3, "One more");
  addText(4, "Another");
  docs.Commentary.reverse();
  const textsOf = async (query) =>
    (await getPage(match, `commentary${query}`)).commentary.map(({ text }) => text);
  const three = ["Ball 3", "Innings break", "One more"];
  assert.deepEqual(await textsOf("?after=2&limit=1"), three);
  assert.deepEqual(await textsOf("?before=4&limit=1"), three);
  assert.deepEqual(await textsOf("?after=1&limit=2"), ["Ball 2", ...three]);
  assert.deepEqual(await textsOf("?after=3&limit=1"), ["Ball 4", "Another"]);
  assert.deepEqual(await textsOf("?before=5&limit=2"), [...three, "Ball 4", "Another"]);

  addText(6, "a");
  addText(6, "b");
  addText(6, "c");
  assert.deepEqual(await textsOf("?limit=1"), ["Ball 6", "a", "b", "c"]);
  addText(6, "d"); // more than one ball can have
  assert.ok(await isDamaged(match, "commentary?limit=1"));
});

test("a summary does not stand in for the missing text of a ball", async () => {
  for (const eventType of ["inningsBreak", "matchResult"]) {
    for (const last of [6, 12]) {
      const { match, addText } = addBalls(12);
      addText(last, "Summary", { eventType });
      const paths = [`after=${last - 1}&limit=1`, `before=${last + 1}&limit=3`, "limit=100"];
      for (const path of paths) assert.ok(!(await isDamaged(match, `commentary?${path}`)), path);

      const own = recordOf("Commentary", match, last);
      assert.equal(own.text, `Ball ${last}`);
      docs.Commentary.splice(docs.Commentary.indexOf(own), 1);
      for (const path of paths) assert.ok(await isDamaged(match, `commentary?${path}`), path);
      assert.ok(!(await isDamaged(match, "commentary?after=0&limit=5"))); // without that ball
    }
  }
});

test("a ball with too many texts gives a safe 500 for every page size", async () => {
  const { match, addText } = addBalls(12);
  for (const text of ["a", "b", "c"]) addText(6, text);
  const sizes = [1, 2, 3, 7, 100];
  const check = async (expected) => {
    for (const limit of sizes) {
      for (const cursor of ["after=5", "before=7"]) {
        const path = `commentary?${cursor}&limit=${limit}`;
        assert.equal(await isDamaged(match, path), expected, path);
      }
    }
  };
  await check(false); // four are allowed
  addText(6, "d");
  await check(true);
  for (const text of ["e", "f", "g", "h"]) addText(6, text);
  assert.equal(docs.Commentary.filter(({ sequence }) => sequence === 6).length, 9);
  await check(true);
  assert.ok(await isDamaged(match, "commentary"));
  // Pages without that ball still work.
  assert.ok(!(await isDamaged(match, "commentary?before=6")));
  assert.ok(!(await isDamaged(match, "commentary?after=6")));
});

// Texts that the Commentary model would refuse.
const BAD_TEXTS = ["", "   ", "\n", "x".repeat(1001), "x".repeat(5000), 5, true, null, ["x"]];
BAD_TEXTS.push(undefined, { password: "hunter22" });

test("a ball whose only text is damaged gives a safe 500", async () => {
  const { match } = addBalls(12);
  const paths = ["after=5&limit=1", "before=7&limit=1", "after=3&limit=4", "limit=100"];
  const check = async (expected, label) => {
    for (const path of paths) {
      assert.equal(await isDamaged(match, `commentary?${path}`), expected, `${path} ${label}`);
    }
    assert.ok(!(await isDamaged(match, "commentary?after=6"))); // without that ball
    assert.ok(!(await isDamaged(match, "commentary?before=6")));
  };
  const entry = recordOf("Commentary", match, 6);
  const good = { ...entry };
  const damages = [
    ...BAD_TEXTS.map((text) => ({ text })),
    ...["hunter22", "", "NORMAL", null, undefined, 5, ["six"]].map((eventType) => ({ eventType })),
    ...["inningsBreak", "matchResult"].map((eventType) => ({ eventType })),
  ];
  for (const damage of damages) {
    Object.assign(entry, good, damage);
    await check(true, JSON.stringify(damage).slice(0, 40));
  }
  for (const field of ["text", "eventType"]) {
    Object.assign(entry, good);
    delete entry[field];
    await check(true, `no ${field}`);
  }
  for (const eventType of ["normal", "boundary", "six", "wicket", "wide", "noBall"]) {
    Object.assign(entry, good, { eventType });
    await check(false, eventType);
  }
});

test("a damaged text about the toss gives a safe 500 in a demo match", async () => {
  for (const isDemo of [true, false]) {
    const { match } = addBalls(5, { isDemo });
    const toss = recordOf("Commentary", match, 0);
    const good = { ...toss };
    const damages = [...BAD_TEXTS.map((text) => ({ text })), { eventType: "hunter22" }];
    damages.push({ eventType: "matchResult" });
    for (const damage of damages) {
      Object.assign(toss, good, damage);
      const label = JSON.stringify(damage).slice(0, 40);
      assert.equal(await isDamaged(match, "commentary"), isDemo, label);
      assert.equal(await isDamaged(match, "commentary?before=1"), isDemo, label);
      assert.ok(!(await isDamaged(match, "commentary?after=0")), label);
    }
    Object.assign(toss, good);
    assert.ok(!(await isDamaged(match, "commentary")));
  }
});

test("damaged entries are shown as null beside a good text of the same ball", async () => {
  const { match, addText } = addBalls(3);
  const damaged = { password: "hunter22" };
  addText(2, "", { overNumber: -1, ballNumber: 1.5 });
  addText(2, ""); // two empty texts are not "the same text twice"
  addText(2, "Innings break", { eventType: "hunter22", overNumber: damaged });
  const { commentary } = await getPage(match, "commentary?after=1&limit=1");
  const shown = commentary.map(({ _id, ...entry }) => entry);
  const nothing = { sequence: 2, overNumber: 0, ballNumber: 2, eventType: null, text: null };
  assert.deepEqual(shown, [
    { ...nothing, eventType: "normal", text: "Ball 2" },
    { ...nothing, overNumber: null, ballNumber: null, eventType: "normal" },
    { ...nothing, eventType: "normal" },
    { ...nothing, overNumber: null, text: "Innings break" },
  ]);

  // Damaged numbers do not make the ball's own text count as missing.
  Object.assign(recordOf("Commentary", match, 3), { overNumber: "0", ballNumber: null });
  const [last] = (await getPage(match, "commentary?after=2")).commentary;
  assert.deepEqual([last.overNumber, last.ballNumber, last.text], [null, null, "Ball 3"]);
});

test("a text that the model would refuse is null, if the ball has a good one", async () => {
  const { match, addText } = addBalls(3);
  const entry = recordOf("Commentary", match, 2);
  addText(2, "A good text");
  const shownFor = async (text) => {
    entry.text = text;
    const { commentary } = await getPage(match, "commentary?after=1&limit=1");
    const { _id, sequence, overNumber, ballNumber, eventType } = commentary[0];
    const shown = { _id, sequence, overNumber, ballNumber, eventType, text: commentary[0].text };
    assert.deepEqual(commentary[0], shown); // the same fields as always
    assert.deepEqual([commentary.length, commentary[1].text], [2, "A good text"]);
    assert.deepEqual([sequence, eventType], [2, "normal"]);
    return shown.text;
  };
  for (const text of ["x", "x".repeat(1000), "FOUR."]) assert.equal(await shownFor(text), text);
  for (const text of BAD_TEXTS) {
    assert.equal(await shownFor(text), null, String(text).slice(0, 10));
  }
});

test("a match without balls has empty pages", async () => {
  const match = addMatch({ status: "upcoming", isDemo: false, deliveryCount: 0 });
  const old = addMatch({ status: "upcoming" });
  for (const field of ["deliveryCount", "isDemo"]) delete old[field];
  const paging = { limit: 20, lastSequence: 0, nextAfter: 0 };
  for (const each of [match, old]) {
    for (const query of ["", "?after=0", "?after=7"]) {
      const deliveries = await getPage(each, `deliveries${query}`);
      assert.deepEqual(deliveries, { deliveries: [], ...paging, hasMore: false });
    }
    const commentary = await getPage(each, "commentary");
    assert.deepEqual(commentary, { commentary: [], ...paging, nextBefore: null });
  }

  // Records from before balls were numbered must not look like an empty history.
  for (const [index, name] of ["Delivery", "Commentary"].entries()) {
    docs[name].push({ _id: newId(), match: old._id, text: "hunter22", ...HIDDEN });
    assert.ok(await isDamaged(old, PAGES[index]));
    await getPage(match, PAGES[index]);
  }
});

test("pages reject bad queries and IDs", async () => {
  const { match } = addBalls(3);
  reads = [];
  const range = (field, min, max) => `${field} must be a whole number from ${min} to ${max}`;
  const lowest = { limit: 1, after: 0, before: 1 };
  const bad = ["", "-1", "1.5", "1e2", "0x10", "%2B5", "%205", "ten", "null", "9".repeat(400)];
  const check = async (path, errors) => {
    const answer = [400, { message: "Validation failed", errors }];
    assert.deepEqual(await get(`/${match._id}/${path}`), answer, path);
  };
  for (const page of PAGES) {
    const cursors = page === "deliveries" ? ["after"] : ["after", "before"];
    for (const field of ["limit", ...cursors]) {
      const highest = field === "limit" ? 100 : 1000000;
      const errors = { [field]: range(field, lowest[field], highest) };
      for (const value of [...bad, highest + 1]) await check(`${page}?${field}=${value}`, errors);
      if (field !== "after") await check(`${page}?${field}=0`, errors);
      await check(`${page}?${field}=1&${field}=2`, errors);
      await check(`${page}?${field}=5&${field}=5`, errors);
    }
    const both = { limit: range("limit", 1, 100), after: range("after", 0, 1000000) };
    await check(`${page}?limit=x&after=x`, both);
  }
  const together = "before cannot be used together with after";
  await check("commentary?after=1&before=3", { before: together });
  assert.deepEqual(reads, []);

  for (const page of PAGES) {
    for (const id of ["abc", "123", "%7B%7D"]) {
      const answer = [400, { message: "Invalid ID", errors: { _id: "Invalid ID" } }];
      assert.deepEqual(await get(`/${id}/${page}`), answer);
    }
    assert.deepEqual(await get(`/${newId()}/${page}`), [404, { message: "Match not found" }]);
    // Written as an operator, the name is not "after", so it has no effect.
    assert.equal((await getPage(match, `${page}?after[$gt]=2`)).nextAfter, 3);
  }
  assert.deepEqual(writes(), []);
});

test("missing, damaged and repeated sequences give a safe 500, and never a gap", async () => {
  const names = { deliveries: "Delivery", commentary: "Commentary" };
  for (const page of PAGES) {
    const name = names[page];
    const remove = (doc) => docs[name].splice(docs[name].indexOf(doc), 1);
    const set = (value) => (doc) => Object.assign(doc, { sequence: value });
    const damages = {
      missing: remove,
      "without a sequence": (doc) => delete doc.sequence,
      repeated: (doc) => docs[name].push({ ...doc, _id: newId() }),
      "the number of the ball before": set(5),
      "a fraction": set(6.5),
      "one more, with a fraction": (doc) =>
        docs[name].push({ ...doc, _id: newId(), sequence: 5.5, text: "Another" }),
      ...{ text: set("6"), nothing: set(null), negative: set(-6), boolean: set(true) },
    };
    for (const [label, damage] of Object.entries(damages)) {
      const { match } = addBalls(12);
      damage(recordOf(name, match, 6));
      const wrong = async (query) => isDamaged(match, `${page}?${query}`);
      assert.ok(await wrong("after=4&limit=4"), `${page}: ${label}`); // in the middle
      assert.ok(await wrong("after=0&limit=6"), `${page}: ${label}`); // the last of the page
      assert.ok(await wrong("limit=100"), `${page}: ${label}`);
      // Pages without the damage still work.
      assert.ok(!(await wrong("after=0&limit=4")), `${page}: ${label}`);
      assert.ok(!(await wrong("after=8&limit=4")), `${page}: ${label}`);
      if (page === "commentary") assert.ok(await wrong("before=8&limit=3"), label);
    }

    // The first and the last ball, and records after the last ball.
    const { match } = addBalls(12);
    remove(recordOf(name, match, 1));
    remove(recordOf(name, match, 12));
    assert.ok(await isDamaged(match, `${page}?after=0&limit=1`));
    assert.ok(await isDamaged(match, `${page}?after=8&limit=4`));
    const { match: other } = addBalls(12);
    other.deliveryCount = 10; // too low
    assert.ok(await isDamaged(other, `${page}?after=8`));
    assert.ok(await isDamaged(other, `${page}?after=10`));
    assert.ok(await isDamaged(other, `${page}?after=11`)); // beyond the count, not the balls
    assert.ok(await isDamaged(other, `${page}?after=99`)); // beyond both
    assert.ok(!(await isDamaged(other, `${page}?after=0&limit=5`)));
    other.deliveryCount = 13; // too high
    assert.ok(await isDamaged(other, `${page}?after=10`));
  }
});

test("a missing text about the toss is damage only in a demo match", async () => {
  for (const isDemo of [true, false]) {
    const { match } = addBalls(5, { isDemo });
    docs.Commentary.splice(docs.Commentary.indexOf(recordOf("Commentary", match, 0)), 1);
    assert.equal(await isDamaged(match, "commentary"), isDemo);
    assert.ok(!(await isDamaged(match, "commentary?limit=5")));
  }
});

test("a damaged or missing deliveryCount is handled as in the score", async () => {
  for (const page of PAGES) {
    const values = [null, true, false, "3", "", -1, 1.5, NaN, new Date(3), [3], { a: 1 }];
    for (const value of values) {
      const { match } = addBalls(3, { deliveryCount: value });
      assert.ok(await isDamaged(match, page), `${page} ${value}`);
    }
    const match = addMatch();
    delete match.deliveryCount;
    assert.ok(await isDamaged(match, page));
  }
});

test("other damaged values are null, and nothing private is shown", async () => {
  const { match, addText } = addBalls(2);
  addText(1, "A good text"); // or the damaged one would make the page fail
  const damaged = { password: "hunter22" };
  const ball = recordOf("Delivery", match, 1);
  const text = recordOf("Commentary", match, 1);
  for (const doc of [ball, text]) {
    for (const field of Object.keys(doc)) {
      if (!["_id", "match", "sequence"].includes(field)) doc[field] = damaged;
    }
  }
  const nulls = (shown, kept) =>
    Object.entries(shown).every(([field, value]) => kept.includes(field) || value === null);
  const { deliveries } = await getPage(match, "deliveries");
  assert.equal(Object.keys(deliveries[0]).length, 14);
  assert.ok(nulls(deliveries[0], ["sequence"]), JSON.stringify(deliveries[0]));
  const { commentary } = await getPage(match, "commentary?after=0");
  assert.equal(Object.keys(commentary[0]).length, 6);
  assert.ok(nulls(commentary[0], ["_id", "sequence"]), JSON.stringify(commentary[0]));

  Object.assign(ball, { runs: -1, extras: "1", extraType: "hunter22", isWicket: 1, bowler: "x" });
  Object.assign(text, { eventType: "hunter22", overNumber: 1.5, ballNumber: true, text: 5 });
  assert.ok(nulls((await getPage(match, "deliveries")).deliveries[0], ["sequence"]));
  const [shown] = (await getPage(match, "commentary?after=0")).commentary;
  assert.ok(nulls(shown, ["_id", "sequence"]));
  for (const doc of [ball, text]) {
    for (const field of Object.keys(doc)) {
      if (!["_id", "match", "sequence"].includes(field)) delete doc[field];
    }
  }
  assert.ok(nulls((await getPage(match, "deliveries")).deliveries[0], ["sequence"]));
});

test("a page loads only what it needs, in two queries", async () => {
  const { match } = addBalls(45);
  const count = ["Match", ["deliveryCount", "isDemo"], undefined];
  const deliveryFields = [
    ...["_id", "ballNumber", "batter", "bowler", "dismissedPlayer", "extraType", "extras"],
    ...["innings", "isLegalDelivery", "isWicket", "nonStriker", "overNumber", "runs"],
    ...["sequence", "wicketType"],
  ];
  const textFields = ["ballNumber", "eventType", "overNumber", "sequence", "text"];
  const cases = {
    "deliveries": [["Delivery", deliveryFields, 21]],
    "deliveries?after=40&limit=100": [["Delivery", deliveryFields, 6]],
    "deliveries?after=45": [["Delivery", deliveryFields, 1]], // nothing new
    "commentary": [["Commentary", textFields, 81]],
    "commentary?before=6&limit=100": [["Commentary", textFields, 25]],
    "commentary?after=45": [["Commentary", textFields, 1]],
  };
  for (const [path, expected] of Object.entries(cases)) {
    reads = [];
    await getPage(match, path);
    const shown = reads.map(([name, fields, limit]) => [
      name,
      name === "Delivery" ? fields : fields.filter((field) => field !== "_id"),
      limit,
    ]);
    // Mongoose may ask for one record by its ID with or without a limit.
    shown[0][2] = undefined;
    assert.deepEqual(shown, [count, ...expected], path);
  }
  assert.deepEqual(writes(), []);
});

test("database failures on a page return a safe 500", async () => {
  const { match } = addBalls(3);
  const fail = async () => {
    throw new Error("Lost mongodb://admin:hunter22@shard-00.abc.mongodb.net");
  };
  const paths = { deliveries: [Match, Delivery], commentary: [Match, Commentary] };
  for (const [path, models] of Object.entries(paths)) {
    for (const Model of models) {
      Model.collection.find = () => ({ toArray: fail });
      Model.collection.findOne = fail;
      assert.ok(await isDamaged(match, path));
      assert.doesNotMatch(logged[0], /Lost|mongodb\.net/);
      connect(Model);
      assert.ok(!(await isDamaged(match, path)));
    }
  }
});

// Does something after the match was read, and just before "Model" is read.
const beforeReading = (Model, work) => {
  const { find } = Model.collection;
  let isWaiting = true;
  Model.collection.find = (filter, options) => {
    if (!isWaiting || options?.session) return find(filter, options);
    isWaiting = false;
    return {
      toArray: async () => {
        await work();
        return find(filter, options).toArray();
      },
    };
  };
  return () => {
    Model.collection.find = find;
    assert.equal(isWaiting, false);
  };
};

test("following a match shows each ball once, even if some are saved mid-request", async () => {
  const playBall = startSimulator();
  const seen = { deliveries: [], commentary: [] };
  const after = { deliveries: 0, commentary: 0 };
  let turn = await playBall();
  const match = { _id: turn.match };
  seen.commentary.push(...(await getPage(match, "commentary?before=1")).commentary);
  const names = { deliveries: Delivery, commentary: Commentary };
  while (!turn.isMatchOver) {
    for (const page of PAGES) {
      if (turn.isMatchOver) break;
      const restore = beforeReading(names[page], async () => {
        turn = await playBall();
      });
      const path = `${page}?after=${after[page]}`;
      const { [page]: list, ...paging } = await getPage(match, path);
      restore();
      assert.equal(paging.lastSequence, turn.sequence - 1); // the new ball comes next time
      assert.equal(paging.nextAfter, turn.sequence - 1);
      seen[page].push(...list);
      after[page] = paging.nextAfter;
    }
  }
  for (const page of PAGES) {
    seen[page].push(...(await getPage(match, `${page}?after=${after[page]}`))[page]);
  }
  assert.deepEqual(numbersOf(seen.deliveries), upTo(1, turn.sequence));
  assert.deepEqual(
    seen.commentary.map(({ _id }) => _id),
    docs.Commentary.map(({ _id }) => String(_id))
  );
  assert.equal(docs.Commentary.length, turn.sequence + 3); // toss, innings break, result
});

test("records after the last ball are damage, unless the match has moved on", async () => {
  for (const [index, page] of PAGES.entries()) {
    const { match } = addBalls(12);
    match.deliveryCount = 10;
    reads = [];
    const restore = beforeReading([Delivery, Commentary][index], () => {
      match.deliveryCount = 12;
    });
    const body = await getPage(match, `${page}?after=8`);
    restore();
    assert.deepEqual([numbersOf(body[page]), body.lastSequence], [[9, 10], 10]);
    assert.equal(reads.filter(([name]) => name === "Match").length, 2);
  }
});

test("every page size shows a whole simulated match, without gaps or repeats", async () => {
  const playBall = startSimulator();
  let turn;
  do turn = await playBall();
  while (!turn.isMatchOver);
  const match = { _id: turn.match };
  const allTexts = docs.Commentary.map(({ text }) => text);
  assert.equal(allTexts.length, turn.sequence + 3);
  for (const limit of [1, 7, 20, 100]) {
    const balls = [];
    for (let after = 0, hasMore = true; hasMore; ) {
      const page = await getPage(match, `deliveries?after=${after}&limit=${limit}`);
      balls.push(...page.deliveries);
      assert.ok(page.nextAfter > after); // or this would never end
      ({ nextAfter: after, hasMore } = page);
    }
    assert.deepEqual(numbersOf(balls), upTo(1, turn.sequence));
    assert.deepEqual(balls.map(({ runs }) => runs), docs.Delivery.map(({ runs }) => runs));

    const older = [];
    for (let before = ""; before !== null; ) {
      const cursor = before === "" ? "" : `&before=${before}`;
      const page = await getPage(match, `commentary?limit=${limit}${cursor}`);
      older.unshift(...page.commentary);
      assert.ok(page.nextBefore === null || before === "" || page.nextBefore < before);
      before = page.nextBefore;
    }
    assert.deepEqual(older.map(({ text }) => text), allTexts, `${limit}`);
  }
});
