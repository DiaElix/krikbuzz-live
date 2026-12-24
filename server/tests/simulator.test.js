const { newId } = require("./setup");
// server.js and the preparation script load .env. These tests must not depend on it.
require("dotenv").config = () => ({ parsed: {} });

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const net = require("node:net");
const mongoose = require("mongoose");
const fakeCollection = require("./fakeCollection");
const { fakeTransactions } = fakeCollection;
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");
const User = require("../models/User");
const { DEMO_TEAMS } = require("../simulator/demoData");
const { playTurn, SimulatorError } = require("../simulator/playTurn");
const { createSimulator } = require("../simulator");
const { inspect } = require("../scripts/prepareSimulator");
const { createToken } = require("../utils/token");

const START = Date.parse("2027-01-01T10:00:00Z");
const SECRET = "mongodb://admin:hunter22@secret-host.invalid:27017";
const NO_SECRETS = /hunter22|admin|secret-host|mongodb:/;
const READY = { isReady: true, conflicts: [], missing: [] };

// ---- A clock that moves only when a test says so ----

const settle = async () => {
  for (let step = 0; step < 30; step++) await new Promise((resolve) => setImmediate(resolve));
};
const useClock = (t) => t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
// Moves the clock in steps of 25 ms, or as given. After each step, everything that became
// possible is done.
const advance = async (t, wait, step = 25) => {
  await settle();
  for (let done = 0; done < wait; done += step) {
    t.mock.timers.tick(Math.min(step, wait - done));
    await settle();
  }
};
const sleep = (wait) => new Promise((resolve) => setTimeout(resolve, wait));
const now = () => Date.now() - START;
// Checks that a promise ends without the clock moving. Only waiting for it could hang.
const ends = async (promise) => {
  let isOver = false;
  promise.then(() => {
    isOver = true;
  });
  for (let tries = 0; tries < 20 && !isOver; tries++) await settle();
  assert.ok(isOver, "It did not end");
};

// A simulator with a pretend playTurn. Each item in "turns" plays one turn, and after the
// last one no ball is due. "times" lists when each turn began.
const build = (turns = [], options = {}) => {
  const times = [];
  const logs = [];
  const errors = [];
  const active = { now: 0, most: 0 };
  const play = async () => {
    times.push(now());
    active.now++;
    active.most = Math.max(active.most, active.now);
    try {
      return turns.length > 0 ? await turns.shift()() : null;
    } finally {
      active.now--;
    }
  };
  const simulator = createSimulator({
    play,
    check: async () => READY,
    log: (line) => logs.push(line),
    logError: (line) => errors.push(line),
    ...options,
  });
  return { simulator, times, logs, errors, active };
};

// A turn as playTurn schedules it: "work" is before the schedule is saved, and "commit"
// is after it.
const ball = ({ work = 0, commit = 0, ...result } = {}) => async () => {
  const startedAt = Date.now();
  if (work > 0) await sleep(work);
  const nextBallAt = new Date(Math.max(startedAt + 2500, Date.now() + 1000));
  if (commit > 0) await sleep(commit);
  return { match: "m1", isNewMatch: false, isMatchOver: false, nextBallAt, ...result };
};
const notDue = async () => null;
const forever = () => new Promise(() => {});
const fails = (error) => async () => {
  throw error;
};

// ---- The pretend database ----

const MODELS = [Team, Player, Match, Innings, Delivery, Commentary, Simulation];
let db;
const setUp = () => {
  const docs = {
    Team: DEMO_TEAMS.map(({ record }) => ({ ...new Team(record).toObject(), __v: 0 })),
    Player: DEMO_TEAMS.flatMap(({ players }) => players.map((p) => new Player(p).toObject())),
    Simulation: [{ _id: "demo", match: null, nextBallAt: new Date(START), turn: 0 }],
  };
  db = { docs: {}, queries: {}, indexes: {}, transactions: fakeTransactions() };
  for (const Model of MODELS) {
    const name = Model.modelName;
    const all = Model.schema.indexes();
    const isScoring = [Innings, Delivery, Commentary].includes(Model);
    db.docs[name] = docs[name] ?? [];
    db.indexes[name] = (isScoring ? all : []).map(([key, { unique }]) => ({
      v: 2,
      key,
      name: Object.entries(key).flat().join("_"),
      ...(unique && { unique }),
    }));
    connect(Model);
  }
};
const connect = (Model, indexes = db.indexes[Model.modelName]) => {
  const uniqueKeys = Model.schema
    .indexes()
    .filter(([, { unique }]) => unique)
    .map(([key]) => Object.keys(key));
  const name = Model.modelName;
  db.queries[name] = fakeCollection(Model, db.docs[name], { uniqueKeys, indexes });
};
const writes = () => Object.values(db.queries).flatMap((queries) => queries.writes);
const copy = () => JSON.stringify(db.docs);
const CAUGHT = () => 0.963; // randomBall then always chooses a catch, so matches are short
const realPlay = () => playTurn({ random: CAUGHT });
// Every sequence once, in order, in each match.
const checkBalls = () => {
  for (const { _id, deliveryCount } of db.docs.Match) {
    const balls = db.docs.Delivery.filter(({ match }) => String(match) === String(_id));
    assert.deepEqual(
      balls.map(({ sequence }) => sequence),
      Array.from({ length: deliveryCount }, (_, index) => index + 1)
    );
  }
};

// ---- Waiting between turns ----

test("the next turn waits for nextBallAt, and at least 1 s after the commit", async (t) => {
  const cases = [
    // [turn, when the next one begins]
    [ball(), 2525],
    [ball({ work: 300 }), 2525],
    [ball({ work: 1500 }), 2525],
    [ball({ work: 2000 }), 3025],
    [ball({ work: 3000, commit: 100 }), 4100],
    [ball({ commit: 1400 }), 2525],
    [ball({ commit: 2000 }), 3000],
    [ball({ commit: 5000 }), 6000],
    [notDue, 1000],
  ];
  for (const [turn, expected] of cases) {
    useClock(t);
    const { simulator, times, active } = build([turn]);
    simulator.start();
    await advance(t, expected - 25);
    assert.deepEqual(times, [0]);
    await advance(t, 25);
    assert.deepEqual(times, [0, expected]);
    assert.equal(active.most, 1);
    await ends(simulator.stop());
    t.mock.timers.reset();
  }
});

test("turns never overlap, however long one takes", async (t) => {
  useClock(t);
  const turns = [ball({ work: 60000 }), ball({ commit: 90000 }), ball({ work: 5 })];
  const { simulator, times, active } = build(turns);
  simulator.start();
  simulator.start(); // a second start changes nothing
  await advance(t, 59000, 1000);
  assert.deepEqual(times, [0]);
  await advance(t, 200000, 500);
  assert.ok(times.length > 3);
  assert.equal(active.most, 1);
  await ends(simulator.stop());
});

test("after a long pause of the program, one turn is played and not many", async (t) => {
  useClock(t);
  const { simulator, times } = build(Array.from({ length: 50 }, () => ball()));
  simulator.start();
  await settle();
  t.mock.timers.tick(60 * 60 * 1000); // as if the computer had slept for an hour
  await settle();
  assert.equal(times.length, 2);
  await advance(t, 2500);
  assert.equal(times.length, 2);
  await advance(t, 25);
  assert.equal(times.length, 3);
  await ends(simulator.stop());
});

test("a clock that is moved back does not cause a very long wait", async (t) => {
  useClock(t);
  const hour = 60 * 60 * 1000;
  const { simulator, times } = build([ball()], { clock: () => Date.now() - hour });
  simulator.start();
  await advance(t, 2500);
  assert.equal(times.length, 1);
  await advance(t, 25);
  assert.equal(times.length, 2);
  await ends(simulator.stop());
});

// ---- Errors ----

test("failed turns are tried again after 1, 2, 4... up to 30 s, until one succeeds", async (t) => {
  useClock(t);
  const failure = fails(new Error(`Lost ${SECRET}`));
  const turns = [...Array(7).fill(failure), notDue, failure, ball(), failure];
  const { simulator, times, logs, errors } = build(turns);
  simulator.start();
  await advance(t, 101000, 100);
  await advance(t, 2525);
  const waits = times.slice(1).map((time, index) => time - times[index]);
  assert.deepEqual(waits.slice(0, 9), [
    ...[1000, 2000, 4000, 8000, 16000, 30000, 30000],
    1000, // not due, which counts as a success
    1000, // so this failure is the first again
  ]);
  assert.equal(errors.length, 9);
  assert.match(errors[0], /^Simulator: a turn failed\. Trying again in 1 s\. Unexpected error/);
  assert.match(errors[6], /Trying again in 30 s\./);
  assert.match(errors[8], /Trying again in 1 s\./); // also after a ball
  assert.doesNotMatch([...logs, ...errors].join(), NO_SECRETS);
  await ends(simulator.stop());
});

test("a SimulatorError stops the simulator for good", async (t) => {
  useClock(t);
  const problem = new SimulatorError("The scores are damaged", { cause: new Error(SECRET) });
  const { simulator, times, errors } = build([ball(), fails(problem), ball()]);
  const ended = simulator.start();
  await advance(t, 2525);
  await ends(ended); // its promise ends, and does not reject
  await advance(t, 10 * 60 * 1000, 1000);
  simulator.start();
  await advance(t, 5000);
  assert.equal(times.length, 2);
  assert.deepEqual(errors, [
    "Simulator: stopped until the server is started again. The scores are damaged",
  ]);
});

test("strange errors and a broken log do not stop the match", async (t) => {
  useClock(t);
  const malformed = Object.defineProperty(new Error("x"), "code", {
    get: () => {
      throw new Error(SECRET);
    },
  });
  const strange = build([fails(malformed), fails(undefined), fails(SECRET), ball()]);
  strange.simulator.start();
  await advance(t, 7000);
  assert.equal(strange.times.length, 4);
  assert.match(strange.errors[0], /no details available$/);
  assert.doesNotMatch(strange.errors.join(), NO_SECRETS);
  await ends(strange.simulator.stop());

  const broken = () => {
    throw new Error("The log is unavailable");
  };
  const turns = [ball({ isNewMatch: true }), fails(new Error("x")), ball()];
  const silent = build(turns, { log: broken, logError: broken });
  silent.simulator.start();
  await advance(t, 2525 + 1000);
  assert.equal(silent.times.length, 3);
  await ends(silent.simulator.stop());
});

test("only starts, ends and problems are logged, not each ball", async (t) => {
  useClock(t);
  const turns = [
    ball({ isNewMatch: true }),
    ball(),
    ball({ isMatchOver: true }),
    ball({ match: "m2", isNewMatch: true }),
    ball({ match: "m2" }),
  ];
  const { simulator, logs, errors } = build(turns);
  simulator.start();
  await advance(t, 5 * 2525);
  await ends(simulator.stop());
  assert.deepEqual(logs, [
    "Simulator: started",
    "Simulator: match m1 started",
    "Simulator: match m1 finished",
    "Simulator: match m2 started",
    "Simulator: stopped",
  ]);
  assert.deepEqual(errors, []);
});

// ---- Stopping ----

test("stopping during a wait ends at once, and nothing is played after it", async (t) => {
  useClock(t);
  const { simulator, times, logs } = build([ball(), ball()]);
  simulator.start();
  await advance(t, 100);
  await ends(Promise.all([simulator.stop(), simulator.stop()])); // the clock does not move
  assert.equal(logs.at(-1), "Simulator: stopped");
  simulator.start();
  await advance(t, 60000, 1000);
  assert.deepEqual(times, [0]);
});

test("stopping during a turn waits for the end of that turn", async (t) => {
  const failsLate = async () => {
    await sleep(3000);
    throw new Error("x");
  };
  for (const turn of [ball({ work: 3000 }), failsLate]) {
    useClock(t);
    const { simulator, times, errors } = build([turn, ball()]);
    simulator.start();
    await advance(t, 100);
    let isOver = false;
    const stopped = simulator.stop().then(() => {
      isOver = true;
    });
    await advance(t, 2875);
    assert.equal(isOver, false);
    await advance(t, 25);
    assert.equal(isOver, true);
    await ends(stopped);
    await advance(t, 60000, 1000);
    assert.equal(times.length, 1);
    assert.doesNotMatch(errors.join(), /Trying again/); // it will not
    t.mock.timers.reset();
  }
});

test("stopping before or during the check plays nothing", async (t) => {
  useClock(t);
  let checks = 0;
  const countCheck = async () => {
    checks++;
    return READY;
  };
  const early = build([ball()], { check: countCheck });
  await ends(early.simulator.stop());
  await ends(early.simulator.start());
  assert.deepEqual([early.times, early.logs, checks], [[], [], 0]);

  const check = async () => {
    await sleep(500);
    return READY;
  };
  const during = build([ball()], { check });
  during.simulator.start();
  await advance(t, 100);
  await ends(during.simulator.stop()); // although the check needs 400 ms more
  await advance(t, 60000, 500);
  assert.deepEqual([during.times, during.logs, during.errors], [[], [], []]);
});

test("a check that ends after stopping plays nothing and logs nothing", async (t) => {
  useClock(t);
  const results = [
    async () => READY,
    async () => ({ isReady: false, conflicts: ["a conflict"], missing: ["a team"] }),
    fails(new Error(SECRET)),
  ];
  for (const result of results) {
    let endCheck;
    const held = new Promise((resolve) => {
      endCheck = resolve;
    });
    const { simulator, times, logs, errors } = build([ball()], { check: () => held.then(result) });
    const started = simulator.start();
    await settle();
    await ends(simulator.stop());
    await ends(started);
    endCheck();
    await advance(t, 5000);
    assert.deepEqual([times, logs, errors], [[], [], []]);
  }
});

test("stopping at the moment the check ends plays nothing", async (t) => {
  useClock(t);
  for (let steps = 0; steps < 8; steps++) {
    const { simulator, times, logs } = build([ball({ work: 50 })]);
    simulator.start(); // the check ends within a few steps
    for (let step = 0; step < steps; step++) await null;
    const before = times.length; // a turn may have begun already, and is then finished
    const stopped = simulator.stop();
    await advance(t, 100);
    await ends(stopped);
    await advance(t, 5000);
    assert.equal(times.length, before, `stopped after ${steps} steps`);
    assert.equal(logs.length, before * 2); // "started" and "stopped", or neither
  }
});

// ---- The check of the database ----

test("the check only reads, and a database that is not ready is never played", async (t) => {
  const cases = {
    "missing: index innings: match + inningsNumber (unique)": () => connect(Innings, []),
    "missing: index deliveries: match + sequence (unique)": () => connect(Delivery, []),
    "missing: index commentaries: match + sequence": () => connect(Commentary, []),
    "missing: collection deliveries": () => connect(Delivery, null),
    "missing: team Demo Rockets": () => db.docs.Team.pop(),
    "missing: player ": () => db.docs.Player.pop(),
    "missing: simulation record": () => db.docs.Simulation.pop(),
    "similar index with other settings": () => {
      const [index] = db.indexes.Innings;
      connect(Innings, [{ ...index, unique: false }]);
    },
    "has a different name": () => (db.docs.Team[0].name = "Changed"),
    "missing or invalid turn": () => (db.docs.Simulation[0].turn = "1"),
    "not a demo match": () => {
      const _id = newId();
      db.docs.Match.push({ _id, isDemo: false });
      db.docs.Simulation[0].match = _id;
    },
  };
  for (const [expected, damage] of Object.entries(cases)) {
    setUp();
    damage();
    const before = copy();
    const { simulator, times, logs, errors } = build([], { check: inspect });
    await ends(simulator.start()); // ends by itself
    assert.ok(errors[0].startsWith("Simulator: not started, because the database is not ready."));
    assert.ok(errors[0].includes(expected), `${expected}: ${errors[0]}`);
    assert.deepEqual([times, logs, writes()], [[], [], []], expected);
    assert.equal(copy(), before);
  }

  // A ready one is played. The check itself still writes nothing.
  useClock(t);
  setUp();
  const { simulator, times } = build([], { check: inspect });
  simulator.start();
  await advance(t, 100);
  assert.deepEqual([times.length, writes(), db.transactions.length], [1, [], 0]);
  await ends(simulator.stop());
});

test("if the database cannot be checked, the simulator stays stopped", async (t) => {
  useClock(t);
  const error = new mongoose.mongo.MongoServerError({ message: SECRET, code: 13 });
  const { simulator, times, errors } = build([ball()], { check: fails(error) });
  await ends(simulator.start());
  await advance(t, 60000, 1000);
  assert.deepEqual(times, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^Simulator: not started, because the check failed\. .*\(code 13\)/);
  assert.doesNotMatch(errors[0], NO_SECRETS);
});

// ---- With the real playTurn ----

const slowNextCommit = (wait) => {
  const { startSession } = mongoose.connection;
  mongoose.connection.startSession = async () => {
    mongoose.connection.startSession = startSession;
    const session = await startSession();
    const commit = session.commitTransaction;
    session.commitTransaction = async () => {
      session.commitTransaction = commit;
      await sleep(wait);
      await commit();
    };
    return session;
  };
};

test("a whole short match, and the start of the next one", async (t) => {
  useClock(t);
  setUp();
  const { simulator, logs, errors } = build([], { play: realPlay, check: inspect });
  simulator.start();
  await advance(t, 20 * 2525 + 100); // 10 balls for each innings
  await ends(simulator.stop());
  assert.deepEqual(errors, []);
  const [first, second] = db.docs.Match;
  assert.deepEqual([first.status, first.result], ["completed", "Match tied"]);
  assert.equal(first.deliveryCount, 20);
  assert.deepEqual([second.status, second.deliveryCount], ["live", 1]);
  assert.equal(db.docs.Simulation[0].turn, 21);
  checkBalls();
  assert.deepEqual(logs, [
    "Simulator: started",
    `Simulator: match ${first._id} started`,
    `Simulator: match ${first._id} finished`,
    `Simulator: match ${second._id} started`,
    "Simulator: stopped",
  ]);
});

test("two simulators share a match without a repeated ball, and one can take over", async (t) => {
  useClock(t);
  setUp();
  const saved = []; // when each ball was saved
  const play = async () => {
    const turn = await realPlay();
    if (turn) saved.push(now());
    return turn;
  };
  const one = build([], { play, check: inspect });
  const two = build([], { play, check: inspect });
  one.simulator.start();
  two.simulator.start();
  await advance(t, 30000);
  assert.ok(saved.length >= 11, `${saved.length} balls`);
  assert.equal(db.docs.Delivery.length, saved.length);
  checkBalls();

  await ends(one.simulator.stop());
  const before = saved.length;
  await advance(t, 30000);
  const waits = saved.slice(before - 1).map((time, i, all) => (i > 0 ? time - all[i - 1] : 0));
  assert.ok(saved.length >= before + 11);
  assert.ok(Math.max(...waits) <= 2500 + 1000 + 50, `waited ${Math.max(...waits)}`);
  checkBalls();
  assert.deepEqual([...one.errors, ...two.errors], []);
  await ends(two.simulator.stop());
});

test("KNOWN LIMIT: after a slow commit, two simulators can play balls close together", async (t) => {
  useClock(t);
  setUp();
  slowNextCommit(5000); // so the next ball is due before the commit has ended
  const saved = [];
  const play = async () => {
    const turn = await realPlay();
    if (turn) saved.push(now());
    return turn;
  };
  const one = build([], { play });
  const two = build([], { play });
  one.simulator.start();
  await settle();
  two.simulator.start();
  await advance(t, 7000);
  // Two different balls, in the right order, but less than a second apart.
  assert.ok(saved[1] - saved[0] < 1000, `${saved[1] - saved[0]} ms apart`);
  checkBalls();
  await ends(Promise.all([one.simulator.stop(), two.simulator.stop()]));
});

// ---- The server ----

const SIMULATOR_FILE = require.resolve("../simulator");

// Starts server.js with a pretend database and any free port. "createSimulator" stands in
// for the real one. Notes signal handlers instead of adding them, and exits instead of
// stopping the test.
const startServer = async (t, setting, createSimulator) => {
  const signals = { SIGINT: [], SIGTERM: [] };
  const state = { logs: [], errors: [], exits: [], signals, connects: 0 };
  if (setting === undefined) delete process.env.SIMULATOR_ENABLED;
  else process.env.SIMULATOR_ENABLED = setting;
  process.env.PORT = "0";
  mongoose.connect = async () => {
    state.connects++;
  };
  for (const Model of [User, Team]) Model.init = async () => {};

  t.mock.method(console, "log", (...parts) => state.logs.push(parts.join(" ")));
  t.mock.method(console, "error", (...parts) => state.errors.push(parts.join(" ")));
  t.mock.method(process, "exit", (code) => state.exits.push(code));
  const on = process.on;
  t.mock.method(process, "on", (name, handler) => {
    if (!state.signals[name]) return on.call(process, name, handler);
    state.signals[name].push(handler);
    return process;
  });
  const createServer = http.createServer;
  t.mock.method(http, "createServer", (app) => {
    state.server = createServer(app);
    return state.server;
  });

  const saved = require.cache[SIMULATOR_FILE];
  delete require.cache[SIMULATOR_FILE];
  if (createSimulator) {
    require.cache[SIMULATOR_FILE] = { ...saved, exports: { createSimulator } };
  }
  delete require.cache[require.resolve("../server")];
  require("../server");
  // Listening needs the operating system, so wait for its event or for an exit.
  for (let tries = 0; state.exits.length === 0 && !state.server?.listening; tries++) {
    assert.ok(tries < 100000, "The server did not start");
    await new Promise((resolve) => setImmediate(resolve));
  }
  await settle();
  state.isLoaded = Object.hasOwn(require.cache, SIMULATOR_FILE);
  require.cache[SIMULATOR_FILE] = saved;
  process.env.SIMULATOR_ENABLED = "false";
  t.after(() => state.server?.close());
  return state;
};
const get = async ({ server }) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  return (await response.json()).status;
};

for (const setting of [undefined, "", "false"]) {
  test(`the simulator is off, and not loaded, if the setting is ${setting}`, async (t) => {
    const state = await startServer(t, setting);
    assert.equal(await get(state), "Backend is running");
    assert.equal(state.isLoaded, false);
    assert.deepEqual(state.signals, { SIGINT: [], SIGTERM: [] }); // the same as before
    assert.doesNotMatch(state.logs.join(), /Simulator:/);
    assert.deepEqual([state.errors, state.exits], [[], []]);
  });
}

for (const setting of ["yes", "TRUE", "True", "1", "0", "on", " true", "False", "hunter22"]) {
  test(`the server refuses the setting "${setting}" before it connects`, async (t) => {
    const listen = t.mock.method(net.Server.prototype, "listen", () => {});
    const state = await startServer(t, setting);
    assert.deepEqual(state.exits, [1]);
    assert.deepEqual(state.errors, [
      "Server startup failed: SIMULATOR_ENABLED must be true or false",
    ]);
    assert.deepEqual([state.connects, listen.mock.callCount(), state.isLoaded], [0, 0, false]);
  });
}

test("if it is on, the simulator starts once, when the server is listening", async (t) => {
  const steps = [];
  const createSimulator = () => ({
    start: () => {
      steps.push("start");
      return forever(); // the server must not wait for this
    },
  });
  const { emit } = net.Server.prototype;
  t.mock.method(net.Server.prototype, "emit", function (name, ...args) {
    if (name === "listening") steps.push(name);
    return emit.call(this, name, ...args);
  });
  const state = await startServer(t, "true", createSimulator);
  assert.deepEqual(steps, ["listening", "start"]);
  assert.equal(await get(state), "Backend is running");
  assert.deepEqual([state.signals.SIGINT.length, state.signals.SIGTERM.length], [1, 1]);
});

test("the API answers even if the check of the database fails", async (t) => {
  const causes = {
    "the database is not ready": () => db.docs.Team.splice(0),
    "the check failed": () => {
      Team.collection.find = () => ({ toArray: fails(new Error(SECRET)) });
    },
  };
  for (const [reason, damage] of Object.entries(causes)) {
    setUp();
    damage();
    const state = await startServer(t, "true"); // with the real simulator and check
    assert.equal(state.isLoaded, true);
    assert.equal(await get(state), "Backend is running");
    assert.ok(state.errors[0].includes(reason), state.errors[0]);
    assert.doesNotMatch(state.errors.join(), NO_SECRETS);
    assert.deepEqual([state.exits, writes(), db.docs.Match], [[], [], []]);
    t.mock.restoreAll();
  }
});

// ---- Shutting down ----

// A server with a pretend simulator, and a clock that moves only when a test says so.
const startForShutdown = async (t, { stop, disconnect = async () => {} } = {}) => {
  const steps = [];
  const createSimulator = () => ({
    start: async () => {},
    stop: async () => {
      steps.push("stop");
      await stop?.();
      steps.push("turn over");
    },
  });
  const state = await startServer(t, "true", createSimulator);
  t.mock.method(mongoose, "disconnect", async () => {
    steps.push("disconnect");
    await disconnect();
    steps.push("closed");
  });
  useClock(t);
  const signal = (name = "SIGINT") => state.signals[name][0]();
  return { ...state, state, steps, signal };
};

test("a signal finishes the turn, closes the database and exits", async (t) => {
  for (const name of ["SIGINT", "SIGTERM"]) {
    const stop = () => sleep(3000);
    const { exits, steps, signal, state, errors } = await startForShutdown(t, { stop });
    signal(name);
    await advance(t, 2975);
    assert.deepEqual([steps, exits], [["stop"], []]);
    assert.equal(state.server.listening, false); // no new requests
    await advance(t, 25);
    assert.deepEqual(steps, ["stop", "turn over", "disconnect", "closed"]);
    assert.deepEqual([exits, errors], [[0], []]);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("a turn gets 5 s to finish and the database 1 s to close, and then it exits", async (t) => {
  const { exits, steps, signal, errors } = await startForShutdown(t, {
    stop: forever,
    disconnect: forever,
  });
  signal();
  await advance(t, 4975);
  assert.deepEqual(steps, ["stop"]);
  await advance(t, 25);
  assert.deepEqual(steps, ["stop", "disconnect"]);
  await advance(t, 975);
  assert.deepEqual(exits, []);
  await advance(t, 25);
  assert.deepEqual(exits, [1]);
  assert.deepEqual(errors, ["Server stopped before everything had finished"]);
});

test("a turn that ends after 4.5 s is a clean shutdown", async (t) => {
  const stop = () => sleep(4500);
  const { exits, steps, signal, errors } = await startForShutdown(t, { stop });
  signal();
  await advance(t, 4475);
  assert.deepEqual([steps, exits], [["stop"], []]);
  await advance(t, 25);
  assert.deepEqual([steps.at(-1), exits, errors], ["closed", [0], []]);
});

test("a shutdown step that fails is not logged in detail, and still exits", async (t) => {
  const cases = [
    { stop: fails(new Error(SECRET)) },
    { disconnect: fails(new Error(SECRET)) },
  ];
  for (const options of cases) {
    const { exits, signal, errors, logs, steps } = await startForShutdown(t, options);
    signal();
    await advance(t, 25);
    assert.deepEqual(exits, [1]);
    assert.ok(steps.includes("disconnect"));
    assert.doesNotMatch([...errors, ...logs].join(), NO_SECRETS);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("a key press that arrives twice within 500 ms counts once", async (t) => {
  const { exits, steps, signal, logs } = await startForShutdown(t, { stop: () => sleep(3000) });
  signal();
  signal(); // at the same moment
  await advance(t, 10, 1);
  signal("SIGTERM");
  await advance(t, 489, 1); // 499 ms after the first
  signal();
  assert.deepEqual([exits, steps], [[], ["stop"]]);
  assert.equal(logs.filter((line) => /Shutting down/.test(line)).length, 1);
  await advance(t, 2525);
  assert.deepEqual(exits, [0]); // the turn could finish
});

test("a signal after 500 ms stops the program at once", async (t) => {
  for (const name of ["SIGINT", "SIGTERM"]) {
    const { exits, steps, signal } = await startForShutdown(t, { stop: forever });
    signal();
    await advance(t, 500);
    assert.deepEqual(exits, []);
    signal(name);
    assert.deepEqual([exits, steps], [[1], ["stop"]]); // without waiting for anything
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("a shutdown during the commit of a real turn saves that ball completely", async (t) => {
  useClock(t);
  setUp();
  slowNextCommit(2000);
  const start = () => createSimulator({ play: realPlay, check: inspect });
  const { signals, exits, errors } = await startServer(t, "true", start);
  t.mock.method(mongoose, "disconnect", async () => {});
  assert.equal(db.docs.Delivery.length, 0); // the commit has not ended
  signals.SIGINT[0]();
  await advance(t, 1975);
  assert.deepEqual([exits, db.docs.Delivery.length], [[], 0]);
  await advance(t, 25);
  assert.deepEqual([exits, errors], [[0], []]);
  await advance(t, 60000, 1000);
  assert.equal(db.docs.Delivery.length, 1); // and no more
  assert.deepEqual([db.docs.Match.length, db.docs.Innings.length], [1, 1]);
  assert.equal(db.docs.Simulation[0].turn, 1);
  checkBalls();
});

// ---- Requests during a shutdown ----

// Waits for the operating system, for example for a connection. Fails if nothing happens.
const until = async (condition, message) => {
  for (let tries = 0; !condition(); tries++) {
    assert.ok(tries < 100000, `This did not happen: ${message}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
};
// A connection that stays open after its answer, as a browser's does.
const openConnection = (t, port, text = "") => {
  const client = { answer: "", isConnected: false, isClosed: false };
  client.socket = net.connect(port, "127.0.0.1", () => {
    client.isConnected = true;
  });
  client.socket.on("data", (data) => {
    client.answer += data;
  });
  client.socket.on("error", (error) => {
    client.error = error.code;
  });
  client.socket.on("close", () => {
    client.isClosed = true;
  });
  client.socket.write(text);
  t.after(() => client.socket.destroy());
  return client;
};
const GET_TEAMS = "GET /api/teams HTTP/1.1\r\nHost: test\r\n\r\n";
const OK = /^HTTP\/1\.1 200 OK\r\n[^]*Connection: close\r\n[^]*\{"teams":\[\]\}$/;

// Like startForShutdown, but the list of teams is answered only when a test says so.
const startWithRequests = async (t, count, options) => {
  const started = await startForShutdown(t, options);
  const { port } = started.state.server.address(); // not known any more after closing
  const waiting = [];
  t.mock.method(Team, "find", () => ({
    sort: () => new Promise((resolve, reject) => waiting.push({ resolve, reject })),
  }));
  const clients = [];
  while (clients.length < count) {
    clients.push(openConnection(t, port, GET_TEAMS));
    await until(() => waiting.length === clients.length, "the request arrives");
  }
  return { ...started, port, waiting, clients };
};

test("open requests are answered before the database closes", async (t) => {
  const started = await startWithRequests(t, 2);
  const { exits, steps, signal, waiting, clients, errors, port } = started;
  signal();
  await advance(t, 3000);
  assert.deepEqual([steps, exits], [["stop", "turn over"], []]);

  // Nobody new can connect.
  const late = openConnection(t, port);
  await until(() => late.isClosed, "the new connection is refused");
  assert.deepEqual([late.isConnected, late.error], [false, "ECONNREFUSED"]);

  waiting[1].resolve([]); // not the first one, which must still be waited for
  await until(() => clients[1].isClosed, "the second request is answered");
  await advance(t, 1500);
  assert.deepEqual([steps.includes("disconnect"), exits], [false, []]);

  waiting[0].resolve([]);
  await until(() => clients[0].isClosed && exits.length > 0, "the first request is answered");
  for (const { answer } of clients) assert.match(answer, OK);
  assert.deepEqual(steps, ["stop", "turn over", "disconnect", "closed"]);
  assert.deepEqual([exits, errors], [[0], []]);
});

test("the ball is still waited for after the last request, and closes with it", async (t) => {
  const stop = () => sleep(3000);
  const { exits, steps, signal, waiting, clients } = await startWithRequests(t, 1, { stop });
  signal();
  await advance(t, 1000);
  waiting[0].resolve([]);
  await until(() => clients[0].isClosed, "the request is answered");
  await advance(t, 1975);
  assert.deepEqual([steps, exits], [["stop"], []]);
  await advance(t, 25);
  assert.deepEqual([steps.at(-1), exits], ["closed", [0]]);
});

test("a request that never finishes is cut off after 5 s", async (t) => {
  const { exits, steps, signal, clients, errors } = await startWithRequests(t, 1);
  signal();
  await advance(t, 4975);
  assert.deepEqual([clients[0].isClosed, steps, exits], [false, ["stop", "turn over"], []]);
  await advance(t, 25);
  await until(() => clients[0].isClosed, "the request is cut off");
  assert.equal(clients[0].answer, "");
  assert.deepEqual([steps.at(-1), exits], ["closed", [1]]);
  assert.deepEqual(errors, ["Server stopped before everything had finished"]);
});

test("if nothing finishes, the whole shutdown takes 6 s", async (t) => {
  const options = { stop: forever, disconnect: forever };
  const { exits, steps, signal } = await startWithRequests(t, 1, options);
  signal();
  await advance(t, 4975);
  assert.deepEqual(steps, ["stop"]); // the database is not closed under an open request
  await advance(t, 1000);
  assert.deepEqual([steps, exits], [["stop", "disconnect"], []]);
  await advance(t, 25);
  assert.deepEqual(exits, [1]);
  await advance(t, 10000, 500);
  assert.equal(exits.length, 1);
});

test("the 6 s hold even if one step ignores its own limit", async (t) => {
  const { exits, signal, state } = await startForShutdown(t);
  const { race } = Promise;
  let races = 0;
  t.mock.method(Promise, "race", (all) => {
    races++;
    return races === 1 ? race.call(Promise, all) : forever(); // the first is for everything
  });
  signal();
  await advance(t, 5975);
  assert.deepEqual([exits, state.server.listening], [[], false]);
  await advance(t, 25);
  assert.deepEqual(exits, [1]);
});

test("the work of a client that has left is finished before the database closes", async (t) => {
  for (const isEarly of [true, false]) {
    const { exits, steps, signal, waiting, clients } = await startWithRequests(t, 1);
    if (!isEarly) signal();
    clients[0].socket.destroy();
    await until(() => clients[0].isClosed, "the client leaves");
    if (isEarly) signal();
    await advance(t, 3000);
    assert.deepEqual([steps, exits], [["stop", "turn over"], []]);
    waiting[0].resolve([]);
    await until(() => exits.length > 0, "the server exits");
    assert.deepEqual([steps.at(-1), exits], ["closed", [0]]);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test("every database step of a client that has left is waited for", async (t) => {
  const { exits, steps, signal, state } = await startForShutdown(t);
  const waiting = [];
  const step = () => new Promise((resolve) => waiting.push(resolve));
  t.mock.method(User, "findById", step);
  t.mock.method(Team, "exists", () => ({ collation: step }));
  t.mock.method(Team, "create", step);
  const body = JSON.stringify({ name: "A", shortName: "B", country: "C" });
  const client = openConnection(
    t,
    state.server.address().port,
    [
      "POST /api/teams HTTP/1.1",
      "Host: test",
      `Authorization: Bearer ${createToken(newId())}`,
      "Content-Type: application/json",
      `Content-Length: ${body.length}`,
      "",
      body,
    ].join("\r\n")
  );
  await until(() => waiting.length === 1, "the first step");
  client.socket.destroy();
  await until(() => client.isClosed, "the client leaves");
  signal();
  // The user is loaded by one handler, and the rest is done by another.
  for (const [index, result] of [{ role: "admin" }, null, { name: "A" }].entries()) {
    await advance(t, 1000);
    assert.equal(waiting.length, index + 1);
    assert.deepEqual([steps.includes("disconnect"), exits], [false, []]);
    waiting[index](result);
  }
  await until(() => exits.length > 0, "the server exits");
  assert.deepEqual([steps.at(-1), exits], ["closed", [0]]);
});

test("work that fails is finished too, with or without its client", async (t) => {
  const { exits, signal, waiting, clients, errors } = await startWithRequests(t, 2);
  clients[0].socket.destroy();
  signal();
  await advance(t, 100);
  waiting[0].reject(new Error(SECRET));
  await advance(t, 100);
  assert.deepEqual(exits, []); // the other one is still open
  waiting[1].reject(new Error(SECRET));
  await until(() => exits.length > 0, "the server exits");
  await until(() => clients[1].isClosed, "the connection closes");
  assert.match(clients[1].answer, /^HTTP\/1\.1 500 [^]*Connection: close/);
  assert.deepEqual(exits, [0]);
  assert.doesNotMatch([clients[1].answer, ...errors].join(), NO_SECRETS);
});

test("the work of a client that has left gets 5 s at most", async (t) => {
  const { exits, steps, signal, clients, errors } = await startWithRequests(t, 1);
  clients[0].socket.destroy();
  signal();
  await advance(t, 4975);
  assert.deepEqual([steps, exits], [["stop", "turn over"], []]);
  await advance(t, 25);
  assert.deepEqual([steps.at(-1), exits], ["closed", [1]]);
  assert.deepEqual(errors, ["Server stopped before everything had finished"]);
});

test("requests that share a connection are followed separately", async (t) => {
  const { exits, steps, signal, waiting, clients } = await startWithRequests(t, 1);
  waiting[0].resolve([]);
  await until(() => /"teams"/.test(clients[0].answer), "the first answer");
  assert.equal(clients[0].isClosed, false);
  // Two more at once. Node answers them in order, so the last one gets no answer.
  clients[0].socket.write(GET_TEAMS + GET_TEAMS);
  await until(() => waiting.length === 3, "both arrive");
  signal();
  await advance(t, 100);
  waiting[1].resolve([]);
  await until(() => clients[0].isClosed, "the connection closes");
  await advance(t, 1000);
  assert.deepEqual([steps.includes("disconnect"), exits], [false, []]); // the last one works
  waiting[2].resolve([]);
  await until(() => exits.length > 0, "the server exits");
  assert.deepEqual(exits, [0]);
  assert.equal(clients[0].answer.match(/HTTP\/1\.1 200/g).length, 2);
});

test("a handler that goes on after its answer is waited for", async (t) => {
  // server.js uses cors() for every request, so a stand-in for it can go on working.
  const file = require.resolve("cors");
  const saved = require.cache[file];
  let endWork;
  const work = new Promise((resolve) => {
    endWork = resolve;
  });
  const slow = async (req, res, next) => {
    next();
    await work;
  };
  require.cache[file] = { ...saved, exports: () => slow };
  t.after(() => {
    require.cache[file] = saved;
  });
  const { exits, steps, signal, state } = await startForShutdown(t);
  const { port } = state.server.address();
  const client = openConnection(t, port, "GET / HTTP/1.1\r\nHost: test\r\n\r\n");
  await until(() => /Backend is running/.test(client.answer), "the answer");
  signal();
  await advance(t, 1000);
  assert.deepEqual([steps, exits], [["stop", "turn over"], []]);
  endWork();
  await until(() => exits.length > 0, "the server exits");
  assert.deepEqual(exits, [0]);
});

test("a client that leaves while sending its request is not waited for", async (t) => {
  const { exits, signal, state } = await startForShutdown(t);
  const text = [
    "POST /api/auth/login HTTP/1.1",
    "Host: test",
    "Content-Type: application/json",
    "Content-Length: 50",
    "",
    "{",
  ].join("\r\n");
  let arrived = false;
  state.server.once("request", () => {
    arrived = true;
  });
  const client = openConnection(t, state.server.address().port, text);
  await until(() => arrived, "the request begins");
  signal();
  await advance(t, 100);
  assert.deepEqual(exits, []);
  client.socket.destroy();
  await until(() => exits.length > 0, "the server exits"); // the clock does not move
  assert.deepEqual(exits, [0]);
});

test("open connections without a request do not delay the shutdown", async (t) => {
  const { exits, signal, state } = await startForShutdown(t);
  const { port } = state.server.address();
  const used = openConnection(t, port, "GET / HTTP/1.1\r\nHost: test\r\n\r\n");
  const unused = openConnection(t, port);
  const unfinished = openConnection(t, port, "GET / HTTP/1.1\r\nHost: te");
  const all = [used, unused, unfinished];
  await until(() => /Backend is running/.test(used.answer), "an answer");
  await until(() => all.every(({ isConnected }) => isConnected), "all connect");
  await settle();
  assert.equal(used.isClosed, false);
  signal();
  await until(() => exits.length > 0, "the server exits"); // the clock does not move
  assert.deepEqual(exits, [0]);
  await until(() => all.every(({ isClosed }) => isClosed), "all are closed");
});

test("a request that arrives completely only during the shutdown is answered too", async (t) => {
  const { exits, signal, waiting, clients, port } = await startWithRequests(t, 1);
  const slow = openConnection(t, port, GET_TEAMS.slice(0, 30));
  await until(() => slow.isConnected, "the slow client connects");
  await settle();
  signal();
  await advance(t, 100);
  slow.socket.write(GET_TEAMS.slice(30));
  await until(() => waiting.length === 2, "the rest arrives");
  waiting[0].resolve([]);
  await until(() => clients[0].isClosed, "the first request is answered");
  await advance(t, 100);
  assert.deepEqual(exits, []);
  waiting[1].resolve([]);
  await until(() => exits.length > 0, "the server exits");
  await until(() => slow.isClosed, "the connection closes");
  assert.match(slow.answer, OK);
  assert.deepEqual(exits, [0]);
});

test("a second Ctrl+C does not wait for open requests", async (t) => {
  const { exits, steps, signal } = await startWithRequests(t, 1);
  signal();
  await advance(t, 475);
  signal();
  assert.deepEqual(exits, []);
  await advance(t, 25);
  signal();
  assert.deepEqual([exits, steps], [[1], ["stop", "turn over"]]);
});

test("Ctrl+C during a check that hangs ends the server at once", async (t) => {
  const plays = [];
  const createStuck = () => createSimulator({ play: async () => plays.push(1), check: forever });
  const { signals, exits, errors, logs } = await startServer(t, "true", createStuck);
  t.mock.method(mongoose, "disconnect", async () => {});
  useClock(t);
  signals.SIGINT[0]();
  await until(() => exits.length > 0, "the server exits"); // the clock does not move
  assert.deepEqual([exits, errors, plays], [[0], [], []]);
  assert.doesNotMatch(logs.join(), /Simulator:/);
});
