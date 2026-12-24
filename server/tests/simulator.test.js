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
  const stopped = during.simulator.stop();
  await advance(t, 60000, 500);
  await ends(stopped);
  assert.deepEqual([during.times, during.logs], [[], []]);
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

test("a turn gets 4 s to finish and the database 1 s to close, and then it exits", async (t) => {
  const { exits, steps, signal, errors } = await startForShutdown(t, {
    stop: forever,
    disconnect: forever,
  });
  signal();
  await advance(t, 3975);
  assert.deepEqual(steps, ["stop"]);
  await advance(t, 25);
  assert.deepEqual(steps, ["stop", "disconnect"]);
  await advance(t, 975);
  assert.deepEqual(exits, []);
  await advance(t, 25);
  assert.deepEqual(exits, [1]);
  assert.deepEqual(errors, ["Server stopped before everything had finished"]);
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
