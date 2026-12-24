// Runs the simulator against a real MongoDB on this computer. Skipped unless
// TEST_MONGODB_URI is set, and it refuses any address that is not local.
//
// Run only this file while TEST_MONGODB_URI is set: the other database tests start the
// seed script. MongoDB must be a new, temporary one:
//   mongod --dbpath <new folder> --port <port> --bind_ip 127.0.0.1
//     --replSet krikbuzz-tests-<any text> --setParameter enableTestCommands=1
// Transactions need the replica set, whose name also shows that it is meant for tests.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
require("dotenv").config = () => ({ parsed: {} }); // these tests must never load .env

const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const os = require("node:os");
const { fork } = require("node:child_process");
const mongoose = require("mongoose");

const { MongoClient, Collection, Db, BSON } = mongoose.mongo;
const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const ADDRESS = uri && `127.0.0.1:${new URL(uri).port}`;
const SET_NAME = /^krikbuzz-tests-\w+$/;
const DATABASE_NAME = /^simtest_[0-9a-f]{24}$/;
const APP_NAME = "simulator-test"; // failures are made only for connections with this name

// ---- Only the temporary database may be changed ----

let current; // the name of the only database that may be changed now

const checkTarget = (client, name) => {
  const servers = [...(client.topology?.description.servers.values() ?? [])];
  const isRightServer =
    servers.length === 1 &&
    servers[0].address === ADDRESS &&
    SET_NAME.test(servers[0].setName);
  if (!isRightServer || !DATABASE_NAME.test(name) || name !== current) {
    throw new Error("STOPPED: this is not the temporary test database");
  }
};
// Every method of the driver that changes data is checked first, also when Mongoose
// calls it. Nothing is sent if the check fails.
const guard = (prototype, methods, nameOf) => {
  for (const method of methods) {
    const original = prototype[method];
    assert.equal(typeof original, "function", method);
    prototype[method] = function (...args) {
      checkTarget(this.client, nameOf(this));
      return original.apply(this, args);
    };
  }
};
guard(
  Collection.prototype,
  [
    ...["insertOne", "insertMany", "updateOne", "updateMany", "replaceOne", "bulkWrite"],
    ...["deleteOne", "deleteMany", "findOneAndUpdate", "findOneAndReplace", "findOneAndDelete"],
    ...["createIndex", "createIndexes", "dropIndex", "dropIndexes", "drop", "rename"],
  ],
  ({ dbName }) => dbName
);
const DATABASE_METHODS = ["createCollection", "dropCollection", "dropDatabase"];
guard(Db.prototype, DATABASE_METHODS, ({ databaseName }) => databaseName);

// Like the app's own connection, but it cannot go to any other server.
const openApp = (name, options) => {
  current = name;
  return mongoose.connection.openUri(uri.replace("localhost", "127.0.0.1"), {
    ...{ dbName: name, directConnection: true, appName: APP_NAME, ...options },
  });
};

// ---- The real server.js in another process ----

// This file is also what the other process runs. It connects only to the database it was
// told, and reports its port. "signal" stands in for Ctrl+C, which cannot be sent here.
const runServer = () => {
  mongoose.connect = () => openApp(process.env.SIMULATOR_TEST_DATABASE);
  const { createServer } = http;
  http.createServer = (app) => {
    const server = createServer(app);
    server.once("listening", () => process.send({ port: server.address().port }));
    return server;
  };
  process.on("message", () => process.emit("SIGINT"));
  Object.assign(process.env, { SIMULATOR_ENABLED: "true", PORT: "0" });
  require("../server");
};

const startServer = () => {
  const child = fork(__filename, [], {
    cwd: os.tmpdir(),
    env: { ...process.env, SIMULATOR_TEST_DATABASE: current },
    silent: true,
  });
  const state = { child, output: "", code: undefined };
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (text) => (state.output += text));
  }
  child.on("message", ({ port }) => (state.port = port));
  state.ended = new Promise((resolve) => {
    child.once("exit", (code) => {
      state.code = code;
      resolve(code);
    });
  });
  children.push(child);
  return state;
};
const children = [];

if (process.env.SIMULATOR_TEST_DATABASE) runServer();
else defineTests();

function defineTests() {
  const Team = require("../models/Team");
  const Match = require("../models/Match");
  const Innings = require("../models/Innings");
  const Delivery = require("../models/Delivery");
  require("../models/User");
  const { playTurn, SimulatorError } = require("../simulator/playTurn");
  const { DEMO_TEAMS } = require("../simulator/demoData");
  const { inspect, prepareSimulator } = require("../scripts/prepareSimulator");
  const { deleteMatch } = require("../controllers/matchController");
  const { deleteTeam } = require("../controllers/teamController");

  let control; // a second connection, to look at the database from outside the app
  const created = [];

  test.before(async () => {
    if (skip) return;
    control = new MongoClient(uri.replace("localhost", "127.0.0.1"), { directConnection: true });
    await control.connect();
    const { setName, me } = await control.db("admin").command({ hello: 1 });
    assert.ok(SET_NAME.test(setName) && me === ADDRESS, "This is not a temporary test MongoDB");
  });
  test.after(async () => {
    for (const child of children) child.kill();
    await mongoose.connection.close();
    await control?.close();
  });

  const databaseNames = async () => {
    const { databases } = await control.db("admin").admin().listDatabases();
    return databases.map(({ name }) => name);
  };

  // Gives "work" a new, empty database, and removes only that one afterwards.
  const withDatabase = async (t, work, { isPrepared = true } = {}) => {
    const name = `simtest_${newId()}`;
    assert.ok(!(await databaseNames()).includes(name));
    await openApp(name, { autoCreate: false, autoIndex: false });
    created.push(name);
    const db = control.db(name);
    try {
      if (isPrepared) await prepare();
      await work(db);
    } finally {
      await setFailure("off");
      const own = children.splice(0);
      for (const child of own) child.kill();
      await mongoose.connection.close();
      assert.ok(created.includes(name) && name === current && db.databaseName === name);
      const collections = (await db.listCollections().toArray()).map((item) => item.name);
      t.diagnostic(`database ${name}: ${collections.sort().join(", ")}`);
      await db.dropDatabase();
      current = undefined;
    }
  };
  // The same as "npm run prepare-simulator -- --apply" with the answer "yes".
  const prepare = async () => {
    const lines = [];
    const log = (line) => lines.push(line);
    const isDone = await prepareSimulator({ confirm: async () => true, log });
    assert.equal(isDone, true, lines.join("\n"));
    return lines;
  };

  // Makes MongoDB itself fail chosen commands from the app.
  const setFailure = (mode, data) =>
    control.db("admin").command({
      configureFailPoint: "failCommand",
      mode,
      ...(data && { data: { appName: APP_NAME, ...data } }),
    });

  // Everything in the database, exactly as stored.
  const readAll = async (db) => {
    const result = {};
    for (const { name } of await db.listCollections().toArray()) {
      const docs = await db.collection(name).find().sort({ _id: 1 }).toArray();
      result[name] = docs.map((doc) => Buffer.from(BSON.serialize(doc)).toString("hex"));
    }
    return result;
  };
  const read = async (db, name, filter = {}) =>
    db.collection(name).find(filter).sort({ sequence: 1, inningsNumber: 1, _id: 1 }).toArray();
  const simulationOf = (db) => db.collection("simulations").findOne({ _id: "demo" });

  // Adds up every match from its deliveries, without the scoring engine.
  const checkScores = async (db) => {
    const matches = await read(db, "matches");
    let balls = 0;
    for (const match of matches) {
      const deliveries = await read(db, "deliveries", { match: match._id });
      const commentary = await read(db, "commentaries", { match: match._id });
      balls += deliveries.length;
      const sequences = deliveries.map(({ sequence }) => sequence);
      assert.deepEqual(sequences, sequences.map((_, index) => index + 1));
      assert.equal(match.deliveryCount, deliveries.length);
      const allInnings = await read(db, "innings", { match: match._id });
      assert.equal(allInnings.length, match.currentInnings);
      for (const innings of allInnings) {
        const own = deliveries.filter((ball) => ball.innings.equals(innings._id));
        const total = (value) => own.reduce((sum, ball) => sum + value(ball), 0);
        assert.equal(innings.runs, total(({ runs, extras }) => runs + extras));
        assert.equal(innings.wickets, total(({ isWicket }) => Number(isWicket)));
        assert.equal(innings.balls, total(({ isLegalDelivery }) => Number(isLegalDelivery)));
      }
      for (const ball of deliveries) {
        const texts = commentary.filter(({ delivery }) => delivery?.equals(ball._id));
        assert.equal(texts.filter(({ text }) => text === ball.commentary).length, 1);
      }
      const isOver = match.status === "completed";
      const extraTexts = 1 + (match.currentInnings - 1) + Number(isOver);
      assert.equal(commentary.length, deliveries.length + extraTexts);
    }
    assert.ok(matches.filter(({ status }) => status === "live").length <= 1);
    return { matches, balls };
  };

  const seeded = (seed) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const CAUGHT = () => 0.963; // always a catch, so an innings has 10 balls
  // Plays without waiting: the time that playTurn sees moves on by 2.5 s for each turn.
  const fastPlayer = (random) => {
    let time = Date.now() + 1000;
    return {
      next: () => {
        time += 2500;
        return playTurn({ clock: () => time, random });
      },
      again: () => playTurn({ clock: () => time, random }),
    };
  };

  // Fails, and so never passes, if the condition does not come true in time.
  const waitFor = async (condition, limit, message) => {
    const end = performance.now() + limit;
    for (;;) {
      const result = await condition();
      if (result) return result;
      assert.ok(performance.now() < end, `Not in time: ${message}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  // ---- The guard ----

  test("the guard refuses every other database", { skip }, (t) =>
    withDatabase(t, async (db) => {
      for (const name of ["krikbuzz", "test", "admin", `simtest_${newId()}`]) {
        const other = control.db(name);
        assert.throws(() => other.collection("x").insertOne({}), /STOPPED/);
        assert.throws(() => other.dropDatabase(), /STOPPED/);
      }
      const remote = new MongoClient("mongodb://tests-must-not-connect.invalid");
      assert.throws(() => remote.db(current).collection("x").insertOne({}), /STOPPED/);
      assert.ok(!(await databaseNames()).includes("krikbuzz"));
      await db.collection("allowed").insertOne({});
    }, { isPrepared: false }));

  // ---- Preparation ----

  test("the check writes nothing, and preparing twice adds nothing more", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const before = await inspect();
      assert.equal(before.isReady, false);
      await prepareSimulator({ log: () => {} }); // without --apply
      assert.deepEqual(await db.listCollections().toArray(), []);

      await prepare();
      const after = await inspect();
      assert.deepEqual([after.isReady, after.missing, after.conflicts], [true, [], []]);
      const indexesOf = async (name) =>
        (await db.collection(name).indexes()).map(({ key, unique }) => [key, Boolean(unique)]);
      assert.deepEqual((await indexesOf("innings"))[1], [{ match: 1, inningsNumber: 1 }, true]);
      assert.deepEqual((await indexesOf("deliveries"))[1], [{ match: 1, sequence: 1 }, true]);
      assert.deepEqual((await indexesOf("commentaries"))[1], [{ match: 1, sequence: 1 }, false]);
      assert.equal((await read(db, "teams")).length, 2);
      assert.equal((await read(db, "players")).length, 22);

      const stored = await readAll(db);
      assert.match((await prepare()).at(-1), /Everything is ready\. Nothing was changed/);
      assert.deepEqual(await readAll(db), stored);
    }, { isPrepared: false }));

  // ---- Playing ----

  test("whole matches are saved correctly, and finished ones never change", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(seeded(3));
      let finished;
      for (let done = 0; done < 2; ) {
        const turn = await player.next();
        assert.ok(turn);
        if (!turn.isMatchOver) continue;
        done++;
        if (done === 1) {
          const [match] = (await checkScores(db)).matches;
          finished = { id: match._id, stored: await readMatch(db, match._id) };
        }
      }
      for (let ball = 0; ball < 5; ball++) await player.next();
      const { matches, balls } = await checkScores(db);
      assert.equal(matches.length, 3);
      assert.equal((await simulationOf(db)).turn, balls);
      assert.deepEqual(await readMatch(db, finished.id), finished.stored);
      const results = matches.map(({ result }) => result);
      assert.match(results[0], /won by|tied/);
      t.diagnostic(`${balls} balls, results: ${results.slice(0, 2).join("; ")}`);
    }));
  const readMatch = async (db, _id) => {
    const lists = [await read(db, "matches", { _id })];
    for (const name of ["innings", "deliveries", "commentaries"]) {
      lists.push(await read(db, name, { match: _id }));
    }
    return lists.flat().map((doc) => Buffer.from(BSON.serialize(doc)).toString("hex"));
  };

  test("turns that run at once conflict in MongoDB, and one of them wins", { skip }, (t) =>
    withDatabase(t, async (db) => {
      let conflicts = 0;
      const count = ({ failure }) => (conflicts += failure.code === 112 ? 1 : 0);
      const client = mongoose.connection.getClient();
      await mongoose.connection.close();
      assert.ok(client);
      await openApp(db.databaseName, {
        ...{ autoCreate: false, autoIndex: false, monitorCommands: true },
      });
      mongoose.connection.getClient().on("commandFailed", count);
      const player = fastPlayer(CAUGHT);
      for (let turn = 1; turn <= 45; turn++) {
        const all = await Promise.all([player.next(), ...[1, 2, 3].map(() => player.again())]);
        assert.equal(all.filter(Boolean).length, 1, `turn ${turn}`);
      }
      const { matches, balls } = await checkScores(db);
      assert.deepEqual([matches.length, balls], [3, 45]);
      assert.ok(conflicts > 0, "MongoDB never reported a conflict, so this proved nothing");
      t.diagnostic(`${conflicts} real write conflicts in 45 turns`);
    }));

  test("the unique indexes refuse a repeated ball or innings", { skip }, (t) =>
    withDatabase(t, async (db) => {
      await fastPlayer(CAUGHT).next();
      const before = await readAll(db);
      for (const Model of [Delivery, Innings]) {
        const saved = await Model.findOne().lean();
        const repeat = () => new Model({ ...saved, _id: newId() });
        await assert.rejects(repeat().save(), { code: 11000 });
        const inTransaction = mongoose.connection.transaction((session) =>
          repeat().save({ session })
        );
        await assert.rejects(inTransaction, { code: 11000 });
      }
      assert.deepEqual(await readAll(db), before);
    }));

  // ---- Failures ----

  // What an ordinary turn sends, as [command, how many].
  const COMMANDS = { findAndModify: 2, find: 2, insert: 2, update: 2, commitTransaction: 1 };

  test("a failed command saves nothing, and the next turn continues", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      await player.next();
      let turns = 1;
      for (const [command, times] of Object.entries(COMMANDS)) {
        for (let skipped = 0; skipped < times; skipped++) {
          const label = `${command} ${skipped + 1}`;
          const before = await readAll(db);
          // 8000 is not an error that the driver tries again.
          const mode = skipped > 0 ? { skip: skipped } : "alwaysOn";
          await setFailure(mode, { failCommands: [command], errorCode: 8000 });
          await assert.rejects(player.next(), { code: 8000 }, label);
          await setFailure("off");
          assert.deepEqual(await readAll(db), before, `${label}: something was saved`);
          assert.equal((await player.again()).turn, ++turns, label);
        }
      }
      assert.equal((await checkScores(db)).balls, turns);
    }));

  test("a temporary error at any command saves exactly one ball", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      await player.next();
      let turns = 1;
      const failures = [
        { errorCode: 112, errorLabels: ["TransientTransactionError"] },
        { closeConnection: true },
      ];
      for (const [command, times] of Object.entries(COMMANDS)) {
        for (let round = 0; round < times * failures.length; round++) {
          const data = { failCommands: [command], ...failures[round % failures.length] };
          await setFailure({ times: 1 }, data);
          const turn = await player.next();
          assert.equal(turn?.turn, ++turns, `${command} ${JSON.stringify(data)}`);
          await setFailure("off");
        }
      }
      assert.equal((await checkScores(db)).balls, turns);
    }));

  test("a commit whose result is unknown is saved once", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      await player.next();
      // MongoDB saves the ball, but answers that it is not sure, twice.
      await setFailure(
        { times: 2 },
        {
          failCommands: ["commitTransaction"],
          writeConcernError: { code: 91, errmsg: "Replication is being shut down" },
        }
      );
      assert.equal((await player.next()).turn, 2);
      assert.equal(await player.again(), null);
      assert.equal((await player.next()).turn, 3);
      assert.equal((await checkScores(db)).balls, 3);
    }));

  test("the match continues after the database has lost its primary server", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      for (let ball = 0; ball < 3; ball++) await player.next();
      const admin = control.db("admin");
      const began = performance.now();
      let failed = 0;
      const stepDown = admin.command({ replSetStepDown: 3, force: true });
      for (let ball = 0; ball < 3; ) {
        assert.ok(performance.now() - began < 60000, "The database did not come back");
        const turn = await player.next().catch(() => {
          failed++;
          return new Promise((resolve) => setTimeout(resolve, 200));
        });
        if (turn) ball++;
      }
      await stepDown;
      const { balls } = await checkScores(db);
      assert.equal((await simulationOf(db)).turn, balls);
      const seconds = ((performance.now() - began) / 1000).toFixed(1);
      t.diagnostic(`3 more balls after ${seconds} s, with ${failed} failed turns`);
    }));

  // ---- Deleting ----

  test("the real delete requests cannot break a match", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      const response = { status: () => ({ end: () => {} }) };
      const remove = (handler, id) => handler({ params: { id: String(id) } }, response);
      let match = newId();
      for (let turn = 1; turn <= 25; turn++) {
        const [played, ...deleted] = await Promise.allSettled([
          player.next(),
          remove(deleteTeam, DEMO_TEAMS[turn % 2].record._id),
          remove(deleteMatch, match),
        ]);
        assert.equal(played.value?.turn, turn, played.reason?.stack);
        for (const { reason } of deleted) assert.ok([404, 409].includes(reason?.status));
        match = played.value.match;
      }
      assert.equal(await Team.countDocuments(), 2);
      assert.equal(await Match.countDocuments(), 2);
      assert.equal((await checkScores(db)).balls, 25);
    }));

  // ---- Real server processes ----

  test("two servers share a match, and one takes over when the other stops", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const servers = [startServer(), startServer()];
      for (const server of servers) {
        await waitFor(() => /Simulator: started/.test(server.output), 20000, "a server started");
      }
      const turnIs = (least) => async () => (await simulationOf(db)).turn >= least;
      await waitFor(turnIs(4), 20000, "4 balls");
      servers[0].child.send("signal");
      assert.equal(await servers[0].ended, 0, servers[0].output);
      const { turn } = await simulationOf(db);
      await waitFor(turnIs(turn + 3), 15000, "3 balls from the other server");
      servers[1].child.send("signal");
      assert.equal(await servers[1].ended, 0, servers[1].output);
      const { matches, balls } = await checkScores(db);
      assert.equal(matches.length, 1);
      assert.equal((await simulationOf(db)).turn, balls);
      for (const { output } of servers) {
        assert.match(output, /Shutting down[^]*Simulator: stopped/);
        assert.doesNotMatch(output, /failed|Unexpected/);
      }
    }));

  test("a server stops for damaged scores, saves nothing and still answers", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      for (let ball = 0; ball < 3; ball++) await player.next();
      await db.collection("innings").updateOne({}, { $inc: { runs: 1 } });
      await db.collection("simulations").updateOne({}, { $set: { nextBallAt: new Date(0) } });
      const names = ["matches", "innings", "deliveries", "commentaries", "simulations", "teams"];
      const pick = (all) => names.map((name) => all[name]);
      const before = pick(await readAll(db));
      const server = startServer();
      await waitFor(() => /stopped until/.test(server.output), 20000, "the simulator stopped");
      assert.match(server.output, /The scores are damaged: innings 1 differs/);
      const answer = await fetch(`http://127.0.0.1:${server.port}/api/teams`);
      assert.equal(answer.status, 200);
      assert.deepEqual(pick(await readAll(db)), before);
      await assert.rejects(player.next(), SimulatorError);
    }));

  test("Ctrl+C during a commit finishes the ball before the server ends", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const block = { blockConnection: true, blockTimeMS: 2000 };
      await setFailure("alwaysOn", { failCommands: ["commitTransaction"], ...block });
      const server = startServer();
      await waitFor(() => /Simulator: started/.test(server.output), 20000, "the server started");
      await new Promise((resolve) => setTimeout(resolve, 700)); // the commit is waiting now
      assert.equal(await db.collection("deliveries").countDocuments(), 0);
      server.child.send("signal");
      assert.equal(await server.ended, 0, server.output);
      assert.equal((await checkScores(db)).balls, 1);
    }));

  // A server that is stopped while its turn is held up in MongoDB.
  const stopDuringTurn = async (db, stop) => {
    const player = fastPlayer(CAUGHT);
    await player.next();
    await db.collection("simulations").updateOne({}, { $set: { nextBallAt: new Date(0) } });
    const before = await readAll(db);
    await setFailure("alwaysOn", {
      ...{ failCommands: ["insert"], blockConnection: true, blockTimeMS: 7000 },
    });
    const server = startServer();
    await waitFor(() => /Simulator: started/.test(server.output), 20000, "the server started");
    await new Promise((resolve) => setTimeout(resolve, 700)); // the turn is claimed now
    const code = await stop(server);
    const ended = performance.now();
    await setFailure("off");
    for (const name of ["matches", "innings", "deliveries", "commentaries", "simulations"]) {
      assert.deepEqual((await readAll(db))[name], before[name], `${name} was half saved`);
    }
    const turn = await waitFor(() => player.next().catch(() => null), 130000, "the next ball");
    assert.equal(turn.turn, 2);
    assert.equal((await checkScores(db)).balls, 2);
    return { code, seconds: (performance.now() - ended) / 1000 };
  };

  test("a turn that misses the shutdown deadline leaves nothing behind", { skip }, (t) =>
    withDatabase(t, async (db) => {
      let seconds;
      const result = await stopDuringTurn(db, async (server) => {
        const began = performance.now();
        server.child.send("signal");
        const code = await server.ended;
        seconds = (performance.now() - began) / 1000;
        assert.match(server.output, /stopped before everything had finished/);
        return code;
      });
      assert.equal(result.code, 1);
      assert.ok(seconds >= 3.9 && seconds < 6, `the server ended after ${seconds} s`);
      t.diagnostic(
        `ended after ${seconds.toFixed(1)} s; next ball ${result.seconds.toFixed(1)} s later`
      );
    }));

  test("a server that is killed during a turn leaves nothing behind", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const { seconds } = await stopDuringTurn(db, (server) => {
        server.child.kill("SIGKILL");
        return server.ended;
      });
      t.diagnostic(`next ball ${seconds.toFixed(1)} s after the server was killed`);
    }));
}
