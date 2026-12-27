const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const { fakeTransactions } = fakeCollection;
const test = require("node:test");
const assert = require("node:assert");
const { execFile } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const mongoose = require("mongoose");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");
const { DEMO_TEAMS, PREVIOUS, bowlersOf } = require("../simulator/demoData");
const { startInnings, startOver, playBall } = require("../simulator/scoring");
const { randomBall, randomBowler } = require("../simulator/randomBall");
const { prepareSimulator, confirmInTerminal, run } = require("../scripts/prepareSimulator");

const MODELS = [Team, Player, Match, Innings, Delivery, Commentary, Simulation];
const [INDIA, AUSTRALIA] = DEMO_TEAMS;
const NEW_INDEXES = [
  "innings: match + inningsNumber (unique)",
  "deliveries: match + sequence (unique)",
  "commentaries: match + sequence",
];
const PLAYER_LINES = DEMO_TEAMS.flatMap(({ players }) => players.map(({ name }) => `player ${name}`));
const RECORD_LINES = [
  "team India",
  "team Australia",
  ...PLAYER_LINES,
  "simulation record",
];
const yes = async () => true;

// Lets work that was started without waiting for it take its next steps.
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

// Starts each test with a pretend database. "docs" and "indexes" are given by model
// name. By default there are no records, and only the simulations collection is missing,
// as after a normal server start.
let transactions;
const setUp = ({ docs = {}, indexes = {} } = {}) => {
  transactions = fakeTransactions();
  const db = { docs: {}, queries: {} };
  for (const Model of MODELS) {
    const name = Model.modelName;
    db.docs[name] = docs[name] ?? [];
    const existing = name in indexes ? indexes[name] : name === "Simulation" ? null : [];
    db.queries[name] = fakeCollection(Model, db.docs[name], { indexes: existing });
  }
  // These would reach the database without using a model's collection.
  const direct = [];
  for (const name of ["collection", "createCollection", "createCollections", "dropCollection",
    "dropDatabase", "bulkWrite", "syncIndexes"]) {
    mongoose.connection[name] = () => {
      direct.push(`connection.${name}`);
      throw new Error(`Tests must not use connection.${name}`);
    };
  }
  db.writes = () => [...Object.values(db.queries).flatMap(({ writes }) => writes), ...direct];
  db.copy = () => JSON.parse(JSON.stringify(db.docs));
  return db;
};

// Runs the command and returns whether it succeeded, and everything it said.
const prepare = async (confirm) => {
  const lines = [];
  const succeeded = await prepareSimulator({ confirm, log: (line) => lines.push(line) });
  await settle();
  return { succeeded, output: lines.join("\n") };
};

const section = (output, title) => {
  const lines = output.split("\n");
  const start = lines.indexOf(`${title}:`) + 1;
  assert.ok(start > 0, `"${title}" is missing from: ${output}`);
  const length = lines.slice(start).findIndex((line) => !line.startsWith("  - "));
  return lines.slice(start, length < 0 ? undefined : start + length).map((line) => line.slice(4));
};

const savedTeam = ({ record }, changes) => ({ ...new Team(record).toObject(), ...changes });
const savedPlayers = ({ players }) => players.map((player) => new Player(player).toObject());

// Runs the whole command as the terminal would, with "typed" as the person's input.
// Connecting is replaced by a function that only counts, so a test can see at once
// whether that step was reached.
const runCommand = async (t, db, args, typed = "", isTTY = true) => {
  const settings = { autoCreate: mongoose.get("autoCreate"), autoIndex: mongoose.get("autoIndex") };
  const { exitCode } = process;
  const said = [];
  const result = { connects: 0, disconnects: 0, settings: null, writesWhenAsked: null };
  const say = (...parts) => said.push(parts.join(" "));
  const mocks = [
    t.mock.method(mongoose, "connect", async () => {
      result.connects++;
      result.settings = [mongoose.get("autoCreate"), mongoose.get("autoIndex")];
    }),
    t.mock.method(mongoose, "disconnect", async () => void result.disconnects++),
    t.mock.method(console, "log", say),
    t.mock.method(console, "error", say),
  ];
  const input = Object.assign(new PassThrough(), { isTTY });
  const output = new PassThrough();
  output.on("data", (text) => {
    if (!String(text).includes('Type "yes"')) return;
    result.writesWhenAsked = db.writes().length;
    input.end(typed); // answer only once asked
  });
  try {
    process.exitCode = undefined;
    await run(args, input, output);
    await settle();
    result.exitCode = process.exitCode ?? 0;
  } finally {
    process.exitCode = exitCode;
    mongoose.set(settings);
    for (const { mock } of mocks) mock.restore();
  }
  return { ...result, output: said.join("\n") };
};

// ---- The demo data ----

test("the demo teams are complete, valid and always the same", async () => {
  assert.equal(DEMO_TEAMS.length, 2);
  const ids = [];
  const names = [];
  for (const team of DEMO_TEAMS) {
    const { record, players } = team;
    const saved = new Team(record);
    await saved.validate();
    // Mongoose would tidy the values if they were not already in their final form.
    for (const field of ["_id", "name", "shortName", "country", "logo", "players"]) {
      assert.equal(String(saved[field]), String(record[field]), field);
    }
    assert.equal(players.length, 11);
    assert.deepEqual(record.players, players.map(({ _id }) => _id));
    for (const player of players) {
      await new Player(player).validate();
      assert.equal(player.team, record._id);
      assert.equal(player.bowlingStyle !== "", bowlersOf(team).includes(player._id), player.name);
    }
    const count = (role) => players.filter((player) => player.role === role).length;
    assert.deepEqual(
      ["Batsman", "Wicketkeeper", "All-rounder", "Bowler"].map(count),
      [4, 1, 2, 4]
    );
    assert.equal(bowlersOf(team).length, 6);
    ids.push(record._id, ...record.players);
    names.push(...players.map(({ name }) => name));
  }
  assert.equal(new Set(ids).size, 24);
  assert.equal(new Set(names).size, 22);
  assert.ok(ids.every((id) => /^de30{18}[12][01]\d$/.test(id)), ids.join());
  // The IDs must never change. For other names, see the top of demoData.js.
  assert.deepEqual(
    DEMO_TEAMS.map(({ record }) => [record._id, record.name, record.shortName]),
    [
      ["de3000000000000000000100", "India", "IN"],
      ["de3000000000000000000200", "Australia", "AU"],
    ]
  );
});

test("the names suit the commentary, the checks and the database", () => {
  const surnames = DEMO_TEAMS.flatMap(({ players }) => players.map(({ name }) => name.split(" ").at(-1)));
  assert.equal(new Set(surnames).size, 22);
  const shortNames = DEMO_TEAMS.map(({ record }) => record.shortName);
  assert.ok(!shortNames.some((name) => ["IND", "AUS"].includes(name))); // the sample teams have them
  for (const { teams, shortNames: old, venue } of PREVIOUS) {
    assert.deepEqual([teams.length, old.length, typeof venue], [2, 2, "string"]);
  }
});

test("teams with the same names but other short names are no conflict", async () => {
  // The sample teams of "npm run seed" are also India and Australia.
  setUp({ docs: { Team: [{ _id: newId(), name: "India", shortName: "IND", players: [] }] } });
  const { succeeded, output } = await prepare(yes);
  assert.equal(succeeded, true, output);
});

test("the scoring engine and the Innings model accept the demo teams", async () => {
  for (const [batting, bowling] of [[INDIA, AUSTRALIA], [AUSTRALIA, INDIA]]) {
    const teams = { battingOrder: batting.record.players, bowlers: bowlersOf(bowling) };
    let state = startInnings({ ...teams, target: null });
    await new Innings({
      ...teams,
      match: newId(),
      battingTeam: batting.record._id,
      bowlingTeam: bowling.record._id,
      inningsNumber: 1,
      striker: state.striker,
      nonStriker: state.nonStriker,
    }).validate();
    while (state.status === "in_progress") {
      if (state.bowler === null) state = startOver(state, randomBowler(state));
      state = playBall(state, randomBall(state)).state;
    }
    assert.ok(["overs", "allOut"].includes(state.endedBy));
  }
});

// ---- Only looking ----

test("by default it reports what is missing and writes nothing", async (t) => {
  mongoose.connection.name = "pretend-db"; // normally set by connecting
  t.after(() => delete mongoose.connection.name);
  const db = setUp();
  const { succeeded, output } = await prepare();
  assert.equal(succeeded, true);
  assert.match(output, /^Database: pretend-db$/m);
  assert.deepEqual(section(output, "Missing indexes"), NEW_INDEXES);
  assert.deepEqual(section(output, "Missing collections"), ["simulations"]);
  assert.deepEqual(section(output, "Existing demo records"), [
    "teams: 0 of 2",
    "players: 0 of 22",
    "simulation record: no",
  ]);
  assert.deepEqual(section(output, "Conflicts"), ["none"]);
  assert.ok(section(output, "Existing indexes").includes("teams: _id"));
  assert.match(output, /Not ready yet\. Nothing was changed/);
  assert.doesNotMatch(output, /Done/);

  assert.deepEqual(db.writes(), []);
  assert.deepEqual([...transactions], []);
  assert.ok(Object.values(db.docs).every((docs) => docs.length === 0));
});

// ---- Asking ----

const answer = (text) => {
  const input = new PassThrough();
  const output = new PassThrough();
  input.end(text);
  return confirmInTerminal(input, output);
};

test('only exactly "yes" is accepted', async () => {
  assert.equal(await answer("yes\n"), true);
  const others = ["", "\n", "y\n", "YES\n", "Yes\n", " yes\n", "yes \n", "yes please\n", "no\n"];
  for (const text of [...others, "no\nyes\n"]) {
    assert.equal(await answer(text), false, JSON.stringify(text));
  }
});

test("any other answer cancels without writing", async () => {
  for (const text of ["no\n", "YES\n", "", "\n"]) {
    const db = setUp();
    const { succeeded, output } = await prepare(() => answer(text));
    assert.equal(succeeded, false);
    assert.match(output, /Cancelled\. Nothing was changed/);
    assert.deepEqual(db.writes(), []);
    assert.deepEqual([...transactions], []);
  }
});

// ---- Adding ----

test("after yes it adds everything, and a second run changes nothing", async () => {
  const other = { _id: newId(), name: "India", shortName: "IND", players: [] };
  const db = setUp({ docs: { Team: [other] } });
  const before = Date.now();
  const { succeeded, output } = await prepare(() => answer("yes\n"));
  assert.equal(succeeded, true, output);
  assert.match(output, /Done\. The database is ready/);
  assert.deepEqual(section(output, "Added"), [
    "collection simulations",
    ...NEW_INDEXES.map((index) => `index ${index}`),
    ...RECORD_LINES,
  ]);
  // Nothing else was written, by any method.
  const counts = {};
  for (const write of db.writes()) counts[write] = (counts[write] ?? 0) + 1;
  assert.deepEqual(counts, { createCollection: 1, createIndex: 3, insertOne: 25 });

  assert.deepEqual(db.docs.Team[0], other);
  assert.equal(db.docs.Team.length, 3);
  assert.equal(db.docs.Player.length, 22);
  for (const { record, players } of DEMO_TEAMS) {
    const team = db.docs.Team.find(({ _id }) => String(_id) === record._id);
    assert.deepEqual(team.players.map(String), record.players);
    for (const player of players) {
      const saved = db.docs.Player.find(({ _id }) => String(_id) === player._id);
      assert.deepEqual([saved.name, String(saved.team)], [player.name, record._id]);
    }
  }
  const [simulation] = db.docs.Simulation;
  assert.deepEqual([simulation._id, simulation.match, simulation.turn], ["demo", null, 0]);
  assert.ok(simulation.nextBallAt.getTime() >= before);

  // Each index is built with the settings from its schema.
  for (const Model of [Innings, Delivery, Commentary]) {
    const [, built, ...more] = await Model.collection.indexes();
    const [[key, { unique }]] = Model.schema.indexes();
    assert.deepEqual([built.key, built.unique, more], [key, unique, []]);
  }
  // One transaction, and every record was inserted inside it.
  assert.deepEqual([...transactions], ["start", "commit", "end"]);
  for (const name of ["Team", "Player", "Simulation"]) {
    const { writes, sessions } = db.queries[name];
    const inserts = writes.filter((write) => write === "insertOne").length;
    assert.equal(inserts, { Team: 2, Player: 22, Simulation: 1 }[name]);
    assert.ok(sessions.filter(Boolean).length > inserts);
  }

  const saved = db.copy();
  const writes = db.writes().length;
  const mustNotAsk = async () => assert.fail("There was nothing to ask");
  for (const confirm of [undefined, mustNotAsk]) {
    const again = await prepare(confirm);
    assert.equal(again.succeeded, true);
    assert.match(again.output, /Everything is ready\. Nothing was changed/);
    assert.deepEqual(section(again.output, "Missing indexes"), ["none"]);
  }
  assert.equal(db.writes().length, writes);
  assert.deepEqual(db.copy(), saved);
});

test("collections that do not exist yet are created", async () => {
  const names = MODELS.map(({ modelName }) => modelName);
  const db = setUp({ indexes: Object.fromEntries(names.map((name) => [name, null])) });
  const { succeeded, output } = await prepare(yes);
  assert.equal(succeeded, true, output);
  assert.equal(section(output, "Missing collections").length, 6);
  assert.deepEqual(db.queries.Match.writes, []);
});

test("matching records are kept, and only missing ones are added", async () => {
  const running = {
    _id: "demo",
    match: newId(),
    nextBallAt: new Date("2026-01-01T00:00:00Z"),
    turn: 412,
  };
  const india = savedTeam(INDIA, { __v: 5 });
  const players = savedPlayers(INDIA);
  const db = setUp({
    docs: {
      Team: [india],
      Player: players.slice(0, 9),
      Match: [{ _id: running.match, isDemo: true }],
      Simulation: [running],
    },
    indexes: { Simulation: [] },
  });
  const before = db.copy();
  const { succeeded, output } = await prepare(yes);
  assert.equal(succeeded, true, output);
  assert.deepEqual(section(output, "Existing demo records"), [
    "teams: 1 of 2",
    "players: 9 of 22",
    "simulation record: yes",
  ]);

  assert.deepEqual(section(output, "Added"), [
    ...NEW_INDEXES.map((index) => `index ${index}`),
    "team Australia",
    ...PLAYER_LINES.slice(9),
  ]);

  const after = db.copy();
  assert.deepEqual(after.Simulation, before.Simulation);
  assert.deepEqual(after.Player.slice(0, 9), before.Player);
  assert.deepEqual([after.Team.length, after.Player.length], [2, 22]);
  // Two players joined this team, so claimTeams added 1 to its hidden version number.
  assert.deepEqual(after.Team[0], { ...before.Team[0], __v: 6 });
});

test("it lists only what it really added", async () => {
  const names = ["Innings", "Delivery", "Commentary"];
  const ready = {
    docs: {
      Team: DEMO_TEAMS.map((team) => savedTeam(team)),
      Player: DEMO_TEAMS.flatMap(savedPlayers),
      Simulation: [{ _id: "demo", match: null, nextBallAt: new Date(), turn: 0 }],
    },
    indexes: { Simulation: [] },
  };
  names.forEach((name, i) => {
    const [[key, { unique }]] = [Innings, Delivery, Commentary][i].schema.indexes();
    ready.indexes[name] = [{ v: 2, key, name: `custom_${i}`, ...(unique && { unique }) }];
  });
  const cases = [
    [{ docs: { Player: ready.docs.Player.toSpliced(3, 1) } }, ["player Suryakumar Yadav"]],
    [{ docs: { Simulation: [] } }, ["simulation record"]],
    [{ indexes: { Delivery: [] } }, [`index ${NEW_INDEXES[1]}`]],
    [{ docs: { Simulation: [] }, indexes: { Simulation: null } },
      ["collection simulations", "simulation record"]],
  ];
  for (const [change, expected] of cases) {
    setUp({
      docs: { ...ready.docs, ...change.docs },
      indexes: { ...ready.indexes, ...change.indexes },
    });
    const { succeeded, output } = await prepare(yes);
    assert.equal(succeeded, true, output);
    assert.deepEqual(section(output, "Added"), expected);
  }
});

// ---- Conflicts ----

test("conflicting records stop it before it asks or writes", async () => {
  const [player] = savedPlayers(INDIA);
  const real = { _id: newId(), name: "Real XI", shortName: "RXI", players: [] };
  const matchId = newId();
  const simulation = { _id: "demo", match: matchId, nextBallAt: new Date(), turn: 1 };
  const cases = [
    [{ Team: [{ ...real, shortName: "AU" }] }, /already uses the short name/],
    [{ Team: [savedTeam(INDIA, { name: "Secret Name" })] }, /different name$/],
    [{ Team: [savedTeam(INDIA, { shortName: "ABC", country: "X" })] }, /shortName, country$/],
    [{ Team: [savedTeam(INDIA, { logo: "https://x.example/a.png" })] }, /different logo$/],
    [{ Team: [savedTeam(INDIA, { players: [] })] }, /different players$/],
    [{ Player: [{ ...player, name: "Secret Name" }] }, /different name$/],
    [{ Player: [{ ...player, role: "Bowler" }] }, /different role$/],
    [{ Player: [{ ...player, team: newId() }] }, /different team$/],
    [{ Player: [{ ...player, _id: newId() }] }, /is not a demo player$/],
    [{ Simulation: [simulation], Match: [{ _id: matchId }] }, /not a demo match$/],
  ];
  for (const [docs, expected] of cases) {
    const db = setUp({ docs });
    const before = db.copy();
    const { succeeded, output } = await prepare(async () => assert.fail("It must not ask"));
    assert.equal(succeeded, false);
    const conflicts = section(output, "Conflicts");
    assert.equal(conflicts.length, 1, output);
    assert.match(conflicts[0], expected);
    assert.match(output, /Stopped because of the conflicts above\. Nothing was changed/);
    assert.doesNotMatch(output, /Secret Name/);
    assert.deepEqual(db.writes(), []);
    assert.deepEqual(db.copy(), before);
  }
});

test("a damaged simulation record is a conflict and is not repaired", async () => {
  const good = { _id: "demo", match: null, nextBallAt: new Date(), turn: 3 };
  const cases = [
    [{ nextBallAt: undefined }, "nextBallAt"],
    [{ nextBallAt: null }, "nextBallAt"],
    [{ nextBallAt: "2026-12-24T10:00:00Z" }, "nextBallAt"], // text, not a date
    [{ nextBallAt: new Date("never") }, "nextBallAt"],
    [{ turn: undefined }, "turn"],
    [{ turn: null }, "turn"],
    [{ turn: "3" }, "turn"],
    [{ turn: -1 }, "turn"],
    [{ turn: 0.5 }, "turn"],
    [{ match: undefined }, "match"],
    [{ match: "Secret Match" }, "match"],
    [{ match: undefined, nextBallAt: undefined, turn: undefined }, "match, nextBallAt, turn"],
  ];
  for (const [change, fields] of cases) {
    const damaged = { ...good, ...change };
    for (const field of Object.keys(change)) if (change[field] === undefined) delete damaged[field];
    for (const confirm of [undefined, async () => assert.fail("It must not ask")]) {
      const db = setUp({ docs: { Simulation: [damaged] }, indexes: { Simulation: [] } });
      const { succeeded, output } = await prepare(confirm);
      assert.equal(succeeded, false, output);
      assert.deepEqual(section(output, "Conflicts"), [
        `The simulation record has a missing or invalid ${fields}`,
      ]);
      assert.doesNotMatch(output, /ready|Done|Secret/);
      assert.deepEqual(db.writes(), []);
      assert.deepEqual(db.docs.Simulation, [damaged]);
    }
  }
});

test("a simulation record without its match gives a warning and is kept", async () => {
  const match = newId();
  const warning = `The simulation record points to match ${match}, which does not exist`;
  const orphan = { _id: "demo", match, nextBallAt: new Date(), turn: 3 };
  const db = setUp({ docs: { Simulation: [orphan] }, indexes: { Simulation: [] } });

  const look = await prepare();
  assert.deepEqual(section(look.output, "Warnings"), [warning]);
  assert.deepEqual(section(look.output, "Conflicts"), ["none"]);
  assert.deepEqual(db.writes(), []);

  // It does not stop the other items from being added, but the warning is repeated.
  const added = await prepare(yes);
  assert.equal(added.succeeded, true, added.output);
  assert.deepEqual(section(added.output, "Warnings that remain"), [warning]);
  assert.deepEqual([db.docs.Simulation, db.docs.Match], [[orphan], []]);

  const again = await prepare();
  assert.match(again.output, /Everything is ready, except for the warning above\./);

  // No match at all is normal before the first one.
  setUp({ docs: { Simulation: [{ ...orphan, match: null }] }, indexes: { Simulation: [] } });
  const { output } = await prepare(yes);
  assert.deepEqual(section(output, "Warnings"), ["none"]);
  assert.doesNotMatch(output, /Warnings that remain/);
});

test("an index that is different or cannot be built is a conflict", async () => {
  const key = { match: 1, sequence: 1 };
  const name = "match_1_sequence_1";
  const similar = /similar index with other settings/;
  const ball = { match: newId(), sequence: 4 };
  const cases = [
    [{ indexes: { Delivery: [{ v: 2, key, name }] } }, similar], // not unique
    [{ indexes: { Commentary: [{ v: 2, key, name, unique: true }] } }, similar],
    [{ indexes: { Delivery: [{ v: 2, key, name, unique: true, sparse: true }] } }, similar],
    [{ indexes: { Delivery: [{ v: 2, key: { innings: 1 }, name }] } }, similar],
    [{ docs: { Delivery: [{ _id: 1, ...ball }, { _id: 2, ...ball }] } }, /share the same values/],
  ];
  for (const [state, expected] of cases) {
    const db = setUp(state);
    const { succeeded, output } = await prepare(yes);
    assert.equal(succeeded, false);
    assert.match(section(output, "Conflicts").join(), expected);
    assert.deepEqual(db.writes(), []);
  }

  // A text shared by several commentary records is allowed.
  setUp({ docs: { Commentary: [{ _id: 1, ...ball }, { _id: 2, ...ball }] } });
  assert.equal((await prepare(yes)).succeeded, true);
});

test("the order and direction of an index's fields must be right", async () => {
  const wrongKeys = [
    { sequence: 1, match: 1 },
    { match: 1, sequence: -1 },
    { match: -1, sequence: 1 },
    { match: 1, sequence: 1, innings: 1 },
    { match: 1 },
  ];
  for (const key of wrongKeys) {
    const wrong = { v: 2, key, name: Object.entries(key).flat().join("_"), unique: true };
    setUp({ indexes: { Delivery: [wrong] } });
    const label = JSON.stringify(key);
    const { output } = await prepare();
    assert.deepEqual(section(output, "Missing indexes"), NEW_INDEXES, label);

    // The right index is added, and the other one is kept.
    assert.equal((await prepare(yes)).succeeded, true, label);
    const [, first, second, ...more] = await Delivery.collection.indexes();
    assert.deepEqual([first, more], [wrong, []]);
    assert.equal(JSON.stringify(second.key), '{"match":1,"sequence":1}');
    assert.equal(second.unique, true);
  }
});

test("changes made while it is asking are noticed", async () => {
  const db = setUp();
  const { succeeded, output } = await prepare(async () => {
    db.docs.Team.push({ _id: newId(), name: "Other", shortName: "IN", players: [] });
    return true;
  });
  assert.equal(succeeded, false);
  assert.equal(section(output, "New conflicts").length, 1);
  assert.deepEqual(db.writes(), []);
});

// ---- Failures ----

test("a failed index stops the later steps and is reported", async (t) => {
  const db = setUp();
  const uri = process.env.MONGODB_URI;
  t.mock.method(Delivery.collection, "createIndex", async () => {
    throw new Error(`Lost connection to ${uri}`);
  });
  const { succeeded, output } = await prepare(yes);
  assert.equal(succeeded, false);
  assert.match(output, /^Failed: Lost connection to \[hidden\]$/m);
  assert.doesNotMatch(output, /Done|tests-must-not-connect/);
  assert.deepEqual(section(output, "Added before that, and kept"), [
    "collection simulations",
    `index ${NEW_INDEXES[0]}`,
  ]);
  assert.deepEqual(db.queries.Commentary.writes, []);
  assert.deepEqual([...transactions], []);
  assert.equal(db.docs.Team.length, 0);

  // After the problem is solved, running it again finishes the work.
  t.mock.restoreAll();
  setUp({ indexes: { Innings: [], Simulation: [] } });
  assert.equal((await prepare(yes)).succeeded, true);
});

test("if one record cannot be saved, none are", async (t) => {
  const db = setUp();
  const insertOne = Player.collection.insertOne;
  let calls = 0;
  t.mock.method(Player.collection, "insertOne", async (...args) => {
    if (++calls === 15) throw new Error("The disk is full");
    return insertOne(...args);
  });
  const { succeeded, output } = await prepare(yes);
  assert.equal(succeeded, false);
  assert.match(output, /^Failed: The disk is full$/m);
  assert.doesNotMatch(output, /Done/);
  assert.deepEqual(section(output, "Added before that, and kept"), [
    "collection simulations",
    ...NEW_INDEXES.map((index) => `index ${index}`),
  ]);
  assert.deepEqual([...transactions], ["start", "abort", "end"]);
  for (const name of ["Team", "Player", "Simulation"]) assert.equal(db.docs[name].length, 0);

  // The indexes were kept, so the next run only adds the records.
  const again = await prepare(yes);
  assert.equal(again.succeeded, true, again.output);
  assert.deepEqual(section(again.output, "Added"), RECORD_LINES);
  assert.deepEqual([db.docs.Team.length, db.docs.Player.length], [2, 22]);
});

test("a conflict or a failed commit in the transaction saves nothing", async (t) => {
  // Somebody adds a team with the same short name after the last look.
  let db = setUp();
  const createIndex = Commentary.collection.createIndex;
  t.mock.method(Commentary.collection, "createIndex", async (...args) => {
    db.docs.Team.push({ _id: newId(), name: "Other", shortName: "AU", players: [] });
    return createIndex(...args);
  });
  let result = await prepare(yes);
  assert.equal(result.succeeded, false);
  assert.match(result.output, /^Failed: New conflict: Team \w+ already uses the short name/m);
  assert.deepEqual([db.docs.Team.length, db.docs.Player.length], [1, 0]);
  assert.deepEqual([...transactions], ["start", "abort", "end"]);

  db = setUp();
  transactions.failCommits.push(new mongoose.mongo.MongoServerError({ message: "No commit" }));
  result = await prepare(yes);
  assert.equal(result.succeeded, false);
  assert.match(result.output, /^Failed: No commit$/m);
  assert.deepEqual([db.docs.Team.length, db.docs.Simulation.length], [0, 0]);

  // MongoDB may ask for the transaction to be started again. Nothing is added twice.
  db = setUp();
  transactions.failCommits.push(
    new mongoose.mongo.MongoServerError({
      message: "Try again",
      errorLabels: ["TransientTransactionError"],
    })
  );
  result = await prepare(yes);
  assert.equal(result.succeeded, true, result.output);
  assert.deepEqual([db.docs.Team.length, db.docs.Player.length], [2, 22]);
  assert.deepEqual(section(result.output, "Added").slice(-25), RECORD_LINES);
  assert.equal(section(result.output, "Added").length, 29);
});

// ---- Only what was approved ----

const NOT_APPROVED = "Failed: Not missing in the report you approved, but missing now";

// Two players and the second team are missing, and so is each item in "without".
const partlyReady = (without = []) => ({
  docs: {
    Team: [savedTeam(INDIA)],
    Player: savedPlayers(INDIA).slice(0, 9),
    Simulation: without.includes("Simulation")
      ? []
      : [{ _id: "demo", match: null, nextBallAt: new Date(), turn: 3 }],
  },
  indexes: { Simulation: [] },
});

test("what is deleted while it is asking is not brought back", async () => {
  const [, secondPlayer] = INDIA.players;
  const cases = [
    ["team India", (db) => db.docs.Team.shift()],
    [`player ${secondPlayer.name}`, (db) => db.docs.Player.splice(1, 1)],
    ["simulation record", (db) => db.docs.Simulation.pop()],
  ];
  for (const [item, remove] of cases) {
    const db = setUp(partlyReady());
    let afterDeletion;
    const { succeeded, output } = await prepare(async () => {
      remove(db);
      afterDeletion = db.copy();
      return true;
    });
    assert.equal(succeeded, false, output);
    assert.ok(output.includes(`${NOT_APPROVED}: ${item}\n`), output);
    assert.deepEqual(section(output, "Added before that, and kept"), ["none"]);
    assert.match(output, /Run this command again without --apply to see a new report\./);
    assert.doesNotMatch(output, /Done/);
    assert.deepEqual(db.writes(), [], `It wrote after somebody deleted: ${item}`);
    assert.deepEqual(db.copy(), afterDeletion);
    assert.deepEqual([...transactions], []);
  }

  // The same for an index and a collection.
  const [[key, options]] = Delivery.schema.indexes();
  const Existing = { v: 2, key, name: "existing", unique: options.unique };
  for (const [indexes, item] of [
    [[], `index ${NEW_INDEXES[1]}`],
    [null, `collection deliveries, index ${NEW_INDEXES[1]}`],
  ]) {
    const db = setUp({ indexes: { Delivery: [Existing] } });
    const { succeeded, output } = await prepare(async () => {
      db.queries.Delivery = fakeCollection(Delivery, db.docs.Delivery, { indexes });
      return true;
    });
    assert.equal(succeeded, false);
    assert.ok(output.includes(`${NOT_APPROVED}: ${item}\n`), output);
    assert.deepEqual(db.writes(), []);
  }
});

test("a team deleted during the transaction is not brought back", async (t) => {
  // Somebody deletes the team just after the transaction has looked at it. MongoDB
  // reports that both changed the team, and the transaction starts again.
  let db = setUp(partlyReady(["Simulation"]));
  const findOne = Simulation.collection.findOne; // the last thing it looks at
  let afterDeletion;
  t.mock.method(Simulation.collection, "findOne", async (filter, options) => {
    const found = await findOne(filter, options);
    if (options?.session && !afterDeletion) {
      await Team.collection.deleteOne({ _id: INDIA.record._id });
      afterDeletion = db.copy();
    }
    return found;
  });
  let result = await prepare(yes);
  assert.deepEqual(afterDeletion.Team, []);
  assert.equal(result.succeeded, false);
  assert.ok(result.output.includes(`${NOT_APPROVED}: team India\n`), result.output);
  assert.deepEqual([...transactions], ["start", "abort", "start", "abort", "end"]);
  assert.deepEqual(db.copy(), afterDeletion, "It inserted records");

  // If the team is reported as missing at the moment it is claimed, nothing is saved.
  db = setUp(partlyReady(["Simulation"]));
  const before = db.copy();
  t.mock.method(Team.collection, "updateOne", async () => ({ matchedCount: 0, modifiedCount: 0 }));
  result = await prepare(yes);
  assert.equal(result.succeeded, false);
  assert.match(result.output, /^Failed: A demo team was deleted at the same time$/m);
  assert.deepEqual([...transactions], ["start", "abort", "end"]);
  assert.deepEqual(db.copy(), before);
});

// Makes the first commit fail in the way that makes MongoDB start the transaction
// again, and calls "change" just before that.
const failFirstCommit = (t, change) => {
  transactions.failCommits.push(
    new mongoose.mongo.MongoServerError({
      message: "Try again",
      errorLabels: ["TransientTransactionError"],
    })
  );
  const insertOne = Simulation.collection.insertOne; // the last step of the transaction
  let calls = 0;
  t.mock.method(Simulation.collection, "insertOne", async (...args) => {
    const result = await insertOne(...args);
    if (++calls === 1) await change();
    return result;
  });
};

test("starting the transaction again never adds more than was approved", async (t) => {
  const [firstPlayer] = INDIA.players;
  const db = setUp(partlyReady(["Simulation"]));
  let afterDeletion;
  failFirstCommit(t, async () => {
    await Player.collection.deleteOne({ _id: firstPlayer._id });
    afterDeletion = db.copy();
  });
  const { succeeded, output } = await prepare(yes);
  assert.equal(afterDeletion.Player.length, 8);
  assert.equal(succeeded, false);
  assert.ok(output.includes(`${NOT_APPROVED}: player ${firstPlayer.name}\n`), output);
  assert.deepEqual([...transactions], ["start", "commit", "start", "abort", "end"]);
  assert.deepEqual(db.copy(), afterDeletion, "It inserted records");
});

test("approved items that somebody else adds first are skipped and kept", async (t) => {
  const theirs = { _id: "demo", match: null, nextBallAt: new Date("2026-01-01"), turn: 9 };
  const australia = savedTeam(AUSTRALIA, { __v: 4 });

  // While it is asking.
  let db = setUp(partlyReady(["Simulation"]));
  let result = await prepare(async () => {
    db.docs.Simulation.push(theirs);
    db.docs.Team.push({ ...australia });
    return true;
  });
  assert.equal(result.succeeded, true, result.output);
  assert.deepEqual(db.docs.Simulation, [theirs]);
  assert.deepEqual([db.docs.Team.length, db.docs.Player.length], [2, 22]);
  assert.equal(db.docs.Team[1].__v, 5); // claimed, because its players were added
  const names = NEW_INDEXES.map((index) => `index ${index}`);
  assert.deepEqual(section(result.output, "Added"), [...names, ...PLAYER_LINES.slice(9)]);

  // While the transaction is running.
  db = setUp(partlyReady(["Simulation"]));
  failFirstCommit(t, async () => {
    db.docs.Simulation.push(theirs);
    db.docs.Team.push({ ...australia });
  });
  result = await prepare(yes);
  assert.equal(result.succeeded, true, result.output);
  assert.deepEqual([...transactions], ["start", "commit", "start", "commit", "end"]);
  assert.deepEqual(db.docs.Simulation, [theirs]);
  assert.deepEqual([db.docs.Team.length, db.docs.Player.length], [2, 22]);
  assert.deepEqual(section(result.output, "Added"), [...names, ...PLAYER_LINES.slice(9)]);
});

test("a deletion that the transaction cannot notice is reported afterwards", async (t) => {
  // This team needs no new players, so the transaction does not touch it.
  const docs = {
    Team: DEMO_TEAMS.map((team) => savedTeam(team)),
    Player: DEMO_TEAMS.flatMap(savedPlayers),
  };
  const db = setUp({ docs, indexes: { Simulation: [] } });
  const insertOne = Simulation.collection.insertOne;
  t.mock.method(Simulation.collection, "insertOne", async (...args) => {
    await Team.collection.deleteOne({ _id: INDIA.record._id });
    return insertOne(...args);
  });
  const { succeeded, output } = await prepare(yes);
  assert.equal(succeeded, false);
  assert.match(output, /^Failed: The final check failed: missing: team India$/m);
  assert.deepEqual([db.docs.Team.length, db.docs.Simulation.length], [1, 1]);
});

test("the pretend database records writes that it does not support", async () => {
  const db = setUp();
  const names = ["insertMany", "bulkWrite", "updateMany", "replaceOne", "deleteMany",
    "findOneAndDelete", "findOneAndReplace", "createIndexes", "dropIndex", "drop", "rename"];
  for (const name of names) {
    assert.throws(() => Simulation.collection[name](), /does not support/, name);
  }
  assert.deepEqual(db.writes(), names);
  // Also when the write is made through Mongoose.
  const record = { _id: "demo", nextBallAt: new Date() };
  await assert.rejects(Simulation.insertMany([record]), /does not support insertMany/);
  await assert.rejects(Simulation.updateMany({}, { turn: 1 }), /does not support updateMany/);
  await assert.rejects(Simulation.deleteMany({}), /does not support deleteMany/);
  assert.deepEqual(db.writes().slice(names.length), ["insertMany", "updateMany", "deleteMany"]);
  assert.throws(() => mongoose.connection.collection("teams"), /must not use/);
  assert.equal(db.writes().at(-1), "connection.collection");
});

test("an aggregation that writes is recorded, even if its error is ignored", async () => {
  const pipelines = [
    ["$out", [{ $out: "teams" }]],
    ["$out", [{ $match: {} }, { $limit: 1 }, { $out: { db: "other", coll: "teams" } }]],
    ["$merge", [{ $match: {} }, { $merge: { into: "teams" } }]],
    ["$merge", [{ $merge: "teams" }, { $limit: 1 }]], // not last
    ["$out", [{ $facet: { part: [{ $match: {} }, { $out: "teams" }] } }]], // inside another
    ["$merge", [{ $unionWith: { coll: "teams", pipeline: [{ $merge: "teams" }] } }]],
  ];
  for (const [stage, pipeline] of pipelines) {
    const db = setUp();
    const label = JSON.stringify(pipeline);
    try {
      await Team.collection.aggregate(pipeline).toArray();
    } catch {
      // Ignored on purpose, as careless code might do.
    }
    await Team.aggregate(pipeline).catch(() => {}); // through Mongoose
    assert.deepEqual(db.writes(), [`aggregate ${stage}`, `aggregate ${stage}`], label);
    assert.throws(() => assert.deepEqual(db.writes(), []), assert.AssertionError);
    assert.throws(() => Team.collection.aggregate(pipeline), /does not support aggregate with/);
  }

  // One that only reads is not a write, whether or not it is supported.
  const db = setUp();
  await assert.rejects(Team.collection.aggregate([{ $match: {} }]).toArray(), /this aggregation/);
  await prepare(); // looks for duplicates with a supported aggregation
  assert.deepEqual(db.writes(), []);
});

test("it does not claim success if the final check fails", async (t) => {
  setUp();
  t.mock.method(Commentary.collection, "createIndex", async () => "not really built");
  const { succeeded, output } = await prepare(yes);
  assert.equal(succeeded, false);
  const missing = `Failed: The final check failed: missing: index ${NEW_INDEXES[2]}\n`;
  assert.ok(output.includes(missing), output);
  assert.doesNotMatch(output, /Done/);
});

// ---- Starting the command ----

test("without --apply it connects safely, does not ask and writes nothing", async (t) => {
  const db = setUp();
  const result = await runCommand(t, db, [], "yes\n");
  assert.deepEqual([result.connects, result.disconnects, result.exitCode], [1, 1, 0]);
  assert.deepEqual(result.settings, [false, false]); // automatic creation was off
  assert.equal(result.writesWhenAsked, null, "It must not ask");
  assert.match(result.output, /Not ready yet\. Nothing was changed/);
  assert.deepEqual(db.writes(), []);
});

test("--apply writes only after exactly yes", async (t) => {
  const answers = [
    ["no", "no\n"],
    ["YES", "YES\n"],
    ["an empty line", "\n"],
    ["the end of the input", ""],
    ["yes with a space", " yes\n"],
  ];
  for (const [label, typed] of answers) {
    const db = setUp();
    const result = await runCommand(t, db, ["--apply"], typed);
    assert.deepEqual(db.writes(), [], `It wrote after ${label}`);
    assert.equal(result.writesWhenAsked, 0, `It did not ask before ${label}`);
    assert.match(result.output, /Cancelled\. Nothing was changed/, label);
    assert.deepEqual([result.connects, result.disconnects, result.exitCode], [1, 1, 1], label);
    assert.ok(Object.values(db.docs).every((docs) => docs.length === 0));
  }

  const db = setUp();
  const result = await runCommand(t, db, ["--apply"], "yes\n");
  assert.equal(result.writesWhenAsked, 0, "It must ask before it writes");
  assert.match(result.output, /Done\. The database is ready/);
  assert.deepEqual([db.docs.Team.length, db.docs.Player.length, result.exitCode], [2, 22, 0]);
});

test("a conflict or an error gives a failing exit code and a safe message", async (t) => {
  for (const args of [[], ["--apply"]]) {
    const team = { _id: newId(), name: "Other", shortName: "IN", players: [] };
    const db = setUp({ docs: { Team: [team] } });
    const result = await runCommand(t, db, args, "yes\n");
    assert.match(result.output, /Stopped because of the conflicts/);
    assert.deepEqual([result.exitCode, result.writesWhenAsked, db.writes()], [1, null, []]);
  }

  let db = setUp();
  t.mock.method(Commentary.collection, "createIndex", async () => {
    throw new Error("No more space");
  });
  let result = await runCommand(t, db, ["--apply"], "yes\n");
  assert.match(result.output, /^Failed: No more space$/m);
  assert.equal(result.exitCode, 1);

  db = setUp();
  t.mock.method(Team.collection, "indexes", async () => {
    throw new Error(`No answer from ${process.env.MONGODB_URI}`);
  });
  result = await runCommand(t, db, []);
  assert.match(result.output, /^Could not check the database: No answer from \[hidden\]$/m);
  assert.deepEqual([result.exitCode, result.disconnects, db.writes()], [1, 1, []]);
});

const REFUSED = [
  [["apply"], /^Usage: npm run prepare-simulator/],
  [["--Apply"], /^Usage: npm run prepare-simulator/],
  [["--apply=yes"], /^Usage: npm run prepare-simulator/],
  [["--apply", "yes"], /^Usage: npm run prepare-simulator/],
  [["--apply", "--apply"], /^Usage: npm run prepare-simulator/],
  [["--help"], /^Usage: npm run prepare-simulator/],
  [[""], /^Usage: npm run prepare-simulator/],
];

test("unsupported arguments are refused before the connection step", async (t) => {
  const withoutPerson = [["--apply"], /^--apply asks a question/, false];
  for (const [args, expected, isTTY] of [...REFUSED, withoutPerson]) {
    const db = setUp();
    const result = await runCommand(t, db, args, "yes\n", isTTY);
    const label = JSON.stringify(args);
    assert.equal(result.connects, 0, `It tried to connect with ${label}`);
    assert.match(result.output, expected, label);
    assert.deepEqual([result.exitCode, result.writesWhenAsked, db.writes()], [1, null, []], label);
  }
});

test("the real command line follows the same rules", async () => {
  const script = path.join(__dirname, "../scripts/prepareSimulator.js");
  // setup.js is loaded first, so connecting fails at once with a message of its own.
  // Runs in the temp folder so that it cannot find the project's .env.
  const start = (args) =>
    new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ["--require", path.join(__dirname, "setup.js"), script, ...args],
        { cwd: os.tmpdir() },
        (error, out, errorOut) => resolve([error?.code ?? 0, out + errorOut])
      );
      child.stdin.end("yes\n");
    });
  const [plain, wrong, withoutPerson] = await Promise.all(
    [[], ["apply"], ["--apply"]].map(start)
  );
  // Shows that this test can see an attempt to connect.
  assert.equal(plain[0], 1);
  assert.match(plain[1], /MongoDB connection failed: Tests must not connect to a database/);
  for (const [[code, output], expected] of [
    [wrong, /Usage: npm run prepare-simulator/],
    [withoutPerson, /must be run by a person in a terminal/],
  ]) {
    assert.doesNotMatch(output, /connect/, "It tried to connect");
    assert.match(output, expected);
    assert.equal(code, 1);
  }
});

test("the server never prepares the simulator by itself", () => {
  const { scripts } = require("../package.json");
  assert.equal(scripts["prepare-simulator"], "node scripts/prepareSimulator.js");
  for (const name of ["start", "dev", "test"]) assert.doesNotMatch(scripts[name], /prepare/);
});
