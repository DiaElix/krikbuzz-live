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
const net = require("node:net");
const os = require("node:os");
const { fork } = require("node:child_process");
const mongoose = require("mongoose");
const { WebSocket } = require("ws");

const { MongoClient, Collection, Db, BSON } = mongoose.mongo;
const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const ADDRESS = uri && `127.0.0.1:${new URL(uri).port}`;
const SET_NAME = /^krikbuzz-tests-\w+$/;
const DATABASE_NAME = /^simtest_[0-9a-f]{24}$/;
const APP_NAME = "simulator-test"; // failures are made only for connections with this name
const LOCAL = "127.0.0.1";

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
// told. "signal" stands in for Ctrl+C, which cannot be sent here. It tells the test:
//   address, port   where it listens
//   played          the number of each ball that this process has saved
//   commit, at      when it asked MongoDB to save a ball, and when MongoDB confirmed it
//                   or this process gave up
//   signalAt        when the shutdown began
//   fullAt          when a turn asked for the full records of the deliveries
const runServer = () => {
  const tell = (message) => process.connected && process.send(message);
  mongoose.connect = async () => {
    await openApp(process.env.SIMULATOR_TEST_DATABASE, { monitorCommands: true });
    reportCommits(mongoose.connection.getClient(), tell);
  };
  const { createServer } = http;
  http.createServer = (...options) => {
    const server = createServer(...options);
    // server.js names only a port, so it would listen on every address of this computer.
    server.listen = function (...values) {
      assert.deepEqual(values, ["0"]); // what server.js asked for
      return net.Server.prototype.listen.call(this, 0, LOCAL);
    };
    server.once("listening", () => tell(server.address()));
    return server;
  };

  // If the test asks for it, no turn starts before the test says "play".
  let play;
  const mayPlay = new Promise((resolve) => {
    play = resolve;
  });
  if (process.env.SIMULATOR_TEST_WAITS !== "true") play();
  const turns = require("../simulator/playTurn");
  const { playTurn } = turns;
  turns.playTurn = async (...options) => {
    await mayPlay;
    const turn = await playTurn(...options);
    if (turn) tell({ played: turn.sequence });
    return turn;
  };

  process.on("message", (message) => {
    if (message === "play") return play();
    tell({ signalAt: Date.now() });
    process.emit("SIGINT");
  });
  // The test has ended or was killed, so nobody else would stop this process.
  process.on("disconnect", () => process.exit(1));
  Object.assign(process.env, { SIMULATOR_ENABLED: "true", PORT: "0" });
  require("../server");
};

// Only the commits of balls. Other transactions just read.
const reportCommits = (client, tell) => {
  const balls = new Map(); // transaction -> number of the ball
  const turns = new Set(); // the transactions that claimed the simulation record
  const commits = new Set();
  const keyOf = ({ lsid, txnNumber }) => `${lsid?.id.toString("hex")} ${txnNumber}`;
  client.on("commandStarted", ({ requestId, commandName, command }) => {
    if (command.findAndModify === "simulations") turns.add(keyOf(command));
    if (command.find === "deliveries" && turns.has(keyOf(command))) tell({ fullAt: Date.now() });
    if (command.insert === "deliveries") balls.set(keyOf(command), command.documents[0].sequence);
    if (commandName !== "commitTransaction" || !balls.has(keyOf(command))) return;
    commits.add(requestId);
    tell({ commit: "asked", at: Date.now() });
  });
  const report = (commit) => ({ requestId }) => {
    if (commits.delete(requestId)) tell({ commit, at: Date.now() });
  };
  client.on("commandSucceeded", report("confirmed"));
  client.on("commandFailed", report("gaveUp"));
};

const startServer = ({ waits = false } = {}) => {
  const child = fork(__filename, [], {
    cwd: os.tmpdir(),
    env: {
      ...process.env,
      SIMULATOR_TEST_DATABASE: current,
      SIMULATOR_TEST_WAITS: String(waits),
    },
    silent: true,
  });
  const state = { child, output: "", code: undefined, played: [] };
  Object.assign(state, { asked: [], confirmed: [], gaveUp: [] }); // times of commits
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (text) => (state.output += text));
  }
  child.on("message", ({ played, commit, at, ...others }) => {
    if (played) state.played.push(played);
    if (commit) state[commit].push(at);
    Object.assign(state, others); // address and port, signalAt or fullAt
  });
  state.ended = new Promise((resolve) => {
    child.once("exit", (code) => {
      state.endedAt = Date.now();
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
  const { createFollower } = require("../realtime/follower");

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
    await openApp(name, { autoCreate: false, autoIndex: false, monitorCommands: true });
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
  const SINGLE = () => 0.5; // always one run, so an innings has 120 balls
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

  // Stores the over of ball 1 as a decimal type. The simulator accepts that, but the short
  // text cannot show it. So every later turn of the match needs the full records.
  const needFullRecords = async (db) => {
    const change = [{ $set: { overNumber: { $toDouble: "$overNumber" } } }];
    const { modifiedCount } = await db.collection("deliveries").updateOne({ sequence: 1 }, change);
    assert.equal(modifiedCount, 1);
  };
  // Counts the commands that "work" sends to MongoDB, and how often it read the deliveries
  // as a short text and as full records.
  const countCommands = async (work) => {
    const counts = {};
    const reads = { short: 0, full: 0 };
    const count = ({ commandName, command }) => {
      counts[commandName] = (counts[commandName] ?? 0) + 1;
      if (command.aggregate === "deliveries") reads.short++;
      if (command.find === "deliveries") reads.full++;
    };
    const client = mongoose.connection.getClient();
    client.on("commandStarted", count);
    try {
      await work();
      return { counts, reads };
    } finally {
      client.off("commandStarted", count);
    }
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

  // Waits for a real server, which must not be reachable from outside.
  const started = async (server, text = /Simulator: started/) => {
    await waitFor(() => text.test(server.output) && server.port, 20000, "the server started");
    assert.equal(server.address, LOCAL);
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
      const { reads } = await countCommands(async () => {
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
      });
      const { matches, balls } = await checkScores(db);
      assert.equal(matches.length, 3);
      assert.equal((await simulationOf(db)).turn, balls);
      assert.deepEqual(await readMatch(db, finished.id), finished.stored);
      const results = matches.map(({ result }) => result);
      assert.match(results[0], /won by|tied/);
      // Normal matches are checked with the short text only. The very first turn checks nothing.
      assert.deepEqual(reads, { short: balls - 1, full: 0 });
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

  // What each kind of turn sends, as [command, how many], and how to prepare it.
  const WRITES = { insert: 2, update: 2, commitTransaction: 1 };
  const KINDS = {
    "an ordinary turn": {
      commands: { findAndModify: 2, find: 1, aggregate: 1, ...WRITES },
      prepareTurn: async () => {},
    },
    "a turn that needs the full records": {
      commands: { findAndModify: 2, find: 3, aggregate: 1, ...WRITES },
      prepareTurn: needFullRecords,
    },
  };
  const checkCommands = async (player, commands) =>
    assert.deepEqual((await countCommands(() => player.next())).counts, commands);

  for (const [kind, { commands, prepareTurn }] of Object.entries(KINDS)) {
    test(`a failed command of ${kind} saves nothing, and the next turn continues`, { skip }, (t) =>
      withDatabase(t, async (db) => {
        const player = fastPlayer(SINGLE);
        await player.next();
        await prepareTurn(db);
        await checkCommands(player, commands);
        let turns = 2;
        for (const [command, times] of Object.entries(commands)) {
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

    test(`a temporary error at any command of ${kind} saves exactly one ball`, { skip }, (t) =>
      withDatabase(t, async (db) => {
        const player = fastPlayer(SINGLE);
        await player.next();
        await prepareTurn(db);
        await checkCommands(player, commands);
        let turns = 2;
        const failures = [
          { errorCode: 112, errorLabels: ["TransientTransactionError"] },
          { closeConnection: true },
        ];
        for (const [command, times] of Object.entries(commands)) {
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

    test(`a commit of ${kind} whose result is unknown is saved once`, { skip }, (t) =>
      withDatabase(t, async (db) => {
        const player = fastPlayer(SINGLE);
        await player.next();
        await prepareTurn(db);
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

    test(`a commit of ${kind} that fails without a clear answer is never repeated`, { skip }, (t) =>
      withDatabase(t, async (db) => {
        const player = fastPlayer(SINGLE);
        await player.next();
        await prepareTurn(db);
        const ballsNow = () => db.collection("deliveries").countDocuments();
        // Saved, but MongoDB reports a problem that the driver does not try again.
        const unsatisfiable = { code: 100, errmsg: "Not enough servers" };
        const fail = { failCommands: ["commitTransaction"] };
        await setFailure({ times: 1 }, { ...fail, writeConcernError: unsatisfiable });
        await assert.rejects(player.next());
        assert.equal(await ballsNow(), 2);
        assert.equal(await player.again(), null); // the ball is there, so none is due
        assert.equal((await player.next()).sequence, 3);
        // Not saved, and the answer does not say so.
        const errorLabels = ["UnknownTransactionCommitResult"];
        const before = await readAll(db);
        await setFailure({ times: 1 }, { ...fail, errorCode: 50, errorLabels });
        await assert.rejects(player.next());
        await setFailure("off");
        assert.deepEqual(await readAll(db), before);
        assert.equal((await player.again()).sequence, 4);
        assert.equal((await checkScores(db)).balls, 4);
      }));
  }

  // The outcome of a turn, and the same turn as it was before the short text: every ball is
  // checked with the full records.
  const outcome = (player) =>
    player.next().then(
      ({ sequence }) => `saved ball ${sequence}`,
      (error) => `${error.name}: ${error.message}`
    );
  const outcomeOfFull = async (player) => {
    const { aggregate } = Delivery;
    Delivery.aggregate = () => ({ collation: () => ({ session: async () => [] }) });
    return outcome(player).finally(() => (Delivery.aggregate = aggregate));
  };

  test("any stored value gives the same result as the full records", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      const [batter] = DEMO_TEAMS[0].record.players;
      for (let ball = 0; ball < 14; ball++) await player.next(); // in the second innings
      const names = ["matches", "innings", "deliveries", "commentaries", "simulations"];
      const saved = {};
      for (const name of names) {
        saved[name] = await db.collection(name).find({}, { promoteValues: false }).toArray();
      }
      // A turn that stops must save nothing, so then only the changed ball is put back. If
      // anything else was saved, the comparison at the end finds it.
      const damaged = saved.deliveries.find(({ sequence }) => Number(sequence) === 12);
      const restore = async (isSaved) => {
        if (!isSaved) {
          await db.collection("deliveries").replaceOne({ _id: damaged._id }, damaged);
          return;
        }
        for (const name of names) {
          await db.collection(name).deleteMany({});
          await db.collection(name).insertMany(saved[name]);
        }
      };
      const stored = await readAll(db);
      const [{ innings }] = await read(db, "deliveries");
      const values = [
        ...[undefined, null, true, "", "x", "wide", "caught", [1], { a: 1 }, new Date(0)],
        ...[0, 1, 36, new BSON.Double(1), new BSON.Double(1.5), new BSON.Double(-0)],
        ...[BSON.Long.fromNumber(1), BSON.Decimal128.fromString("1"), new BSON.BSONSymbol("wide")],
        ...[newId(), new mongoose.Types.ObjectId(batter), innings],
      ];
      const results = { saved: 0, stopped: 0, refused: 0 };
      const fields = Object.keys(saved.deliveries[0]).filter((field) => field !== "_id");
      assert.equal(fields.length, 19);
      for (const field of fields) {
        for (const value of values) {
          const change =
            value === undefined ? { $unset: { [field]: 1 } } : { $set: { [field]: value } };
          const damage = () => db.collection("deliveries").updateOne({ sequence: 12 }, change);
          const seen = [];
          for (const play of [outcome, outcomeOfFull]) {
            // The unique index does not allow a second ball 1.
            const error = await damage().then(() => null, (reason) => reason);
            if (error) {
              assert.deepEqual([field, error.code], ["sequence", 11000]);
              break;
            }
            seen.push(await play(player));
            await restore(seen.at(-1).startsWith("saved"));
          }
          if (seen.length === 0) {
            results.refused++;
            continue;
          }
          const label = `${field}: ${BSON.EJSON.stringify({ value }, { relaxed: false })}`;
          assert.equal(seen[0], seen[1], label);
          assert.match(seen[0], /^(saved ball 15$|SimulatorError: The scores are damaged)/, label);
          results[seen[0].startsWith("saved") ? "saved" : "stopped"]++;
        }
      }
      assert.deepEqual(await readAll(db), stored);
      t.diagnostic(`${fields.length} fields: ${JSON.stringify(results)}`);
      assert.equal(results.refused, 5); // 1 as each type of number, and a list of it
      assert.ok(results.saved > 0 && results.stopped > 0);
    }));

  // Plays the same turn with and without the short text. Both must stop with this message,
  // and save nothing.
  const bothStop = async (db, player, message, label) => {
    const before = await readAll(db);
    const seen = [await outcome(player), await outcomeOfFull(player)];
    assert.equal(seen[0], seen[1], label);
    assert.match(seen[0], message, label);
    assert.deepEqual(await readAll(db), before, `${label}: something was saved`);
  };

  test("an innings ID that looks like an instruction stops the simulator", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      const innings = db.collection("innings");
      let cases = 0;
      // The first innings, the second, and a finished match.
      for (const balls of [5, 14, 20]) {
        while ((await db.collection("deliveries").countDocuments()) < balls) await player.next();
        for (const saved of await innings.find({}, { promoteValues: false }).toArray()) {
          for (const _id of ["$innings", "$$ROOT", "$$this", "$_id", "$missing", "$", "innings"]) {
            await innings.deleteOne({ _id: saved._id });
            await innings.insertOne({ ...saved, _id });
            const label = `${balls} balls, innings ${saved.inningsNumber}: ${_id}`;
            await bothStop(db, player, /^SimulatorError: The scores are damaged/, label);
            await innings.deleteOne({ _id });
            await innings.insertOne(saved);
            cases++;
          }
        }
      }
      // Without damage, the finished match is replaced.
      assert.equal((await player.next()).isNewMatch, true);
      t.diagnostic(`${cases} damaged innings IDs`);
    }));

  test("a sequence of another number type is treated as in the full records", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(SINGLE);
      for (let ball = 0; ball < 6; ball++) await player.next();
      const deliveries = db.collection("deliveries");
      const change = async (sequence, value, type) => {
        const { _id } = await deliveries.findOne({ sequence });
        await deliveries.updateOne({ _id }, { $set: { sequence: value } });
        assert.equal(await deliveries.countDocuments({ _id, sequence: { $type: type } }), 1);
        return () => deliveries.updateOne({ _id }, { $set: { sequence } });
      };
      const { Long, Double, Decimal128 } = BSON;

      // The right number as another type. These two have always been accepted.
      for (const [type, value] of [["long", Long.fromNumber(3)], ["double", new Double(3)]]) {
        const undo = await change(3, value, type);
        for (const play of [outcome, outcomeOfFull]) {
          const balls = await deliveries.countDocuments();
          let result;
          const { reads } = await countCommands(async () => (result = await play(player)));
          assert.equal(result, `saved ball ${balls + 1}`, type);
          assert.equal(reads.full, 1, `${type} must be checked with the full records`);
        }
        await undo();
      }
      const undo = await change(3, Decimal128.fromString("3"), "decimal");
      const missing = /^SimulatorError: The scores are damaged: delivery 3 is missing$/;
      await bothStop(db, player, missing, "decimal");
      await undo();

      // Wrong numbers, also on both sides of the 6 digits that the short text has room for.
      const wrong = [
        ...[999999, 1000000, 2 ** 31 - 1, 0, -1].map((number) => ["int", number]),
        ...[["long", Long.fromNumber(999999)], ["long", Long.fromNumber(1000000)]],
        ...[["double", new Double(999999)], ["double", new Double(1000000)]],
        ...[["double", new Double(3.5)], ["decimal", Decimal128.fromString("1000000")]],
      ];
      for (const [type, value] of wrong) {
        const undoWrong = await change(3, value, type);
        await bothStop(db, player, /is missing$/, `${type} ${value}`);
        await undoWrong();
      }
      assert.match(await outcome(player), /^saved ball/);
      await checkScores(db);
    }));

  test("texts are compared exactly, whatever rules the collection has", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const player = fastPlayer(CAUGHT);
      for (let ball = 0; ball < 4; ball++) await player.next();
      // The same records in a collection that takes "Caught" for "caught".
      const saved = await db.collection("deliveries").find({}, { promoteValues: false }).toArray();
      await db.collection("deliveries").drop();
      await db.createCollection("deliveries", { collation: { locale: "en", strength: 2 } });
      const deliveries = db.collection("deliveries");
      await deliveries.createIndex({ match: 1, sequence: 1 }, { unique: true });
      await deliveries.insertMany(saved);
      assert.equal(await deliveries.countDocuments({ wicketType: "CAUGHT" }), 4);

      const { reads } = await countCommands(() => player.next());
      assert.deepEqual(reads, { short: 1, full: 0 });
      for (const wicketType of ["Caught", "CAUGHT", "caught "]) {
        await deliveries.updateOne({ sequence: 2 }, { $set: { wicketType } });
        await bothStop(db, player, /^SimulatorError: The scores are damaged/, wicketType);
      }
      await deliveries.updateOne({ sequence: 2 }, { $set: { wicketType: "caught" } });
      assert.equal(await outcome(player), "saved ball 6");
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
      for (const server of servers) await started(server);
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
      await started(server, /stopped until/);
      assert.match(server.output, /The scores are damaged: innings 1 differs/);
      const url = `http://${LOCAL}:${server.port}/api/teams`;
      const answer = await fetch(url, { signal: AbortSignal.timeout(10000) });
      assert.equal(answer.status, 200);
      assert.deepEqual(pick(await readAll(db)), before);
      await assert.rejects(player.next(), SimulatorError);
    }));

  test("Ctrl+C during a commit finishes the ball before the server ends", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const block = { blockConnection: true, blockTimeMS: 2000 };
      await setFailure("alwaysOn", { failCommands: ["commitTransaction"], ...block });
      const server = startServer();
      await started(server);
      await new Promise((resolve) => setTimeout(resolve, 700)); // the commit is waiting now
      assert.equal(await db.collection("deliveries").countDocuments(), 0);
      server.child.send("signal");
      assert.equal(await server.ended, 0, server.output);
      assert.equal((await checkScores(db)).balls, 1);
    }));

  // A server that is told to stop while its turn waits for the full records.
  const stopDuringFullRead = async (db, blockTimeMS) => {
    const player = fastPlayer(CAUGHT);
    await player.next();
    await needFullRecords(db);
    await db.collection("simulations").updateOne({}, { $set: { nextBallAt: new Date(0) } });
    const before = await readAll(db);
    const server = startServer({ waits: true });
    await started(server);
    const namespace = `${db.databaseName}.deliveries`;
    const block = { failCommands: ["find"], namespace, blockConnection: true, blockTimeMS };
    await setFailure("alwaysOn", block);
    server.child.send("play");
    await waitFor(() => server.fullAt, 10000, "the turn asks for the full records");
    server.child.send("signal");
    await waitFor(() => server.signalAt, 2000, "the shutdown begins");
    await setFailure("off"); // the read that has begun still waits
    const code = await server.ended;
    return { player, before, server, code, seconds: (server.endedAt - server.signalAt) / 1000 };
  };

  test("a shutdown while the full records are read finishes the ball", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const { player, server, code, seconds } = await stopDuringFullRead(db, 1500);
      assert.equal(code, 0, server.output);
      assert.deepEqual([server.played, server.confirmed.length], [[2], 1]);
      assert.ok(server.asked[0] > server.signalAt, "the ball was saved before the shutdown");
      assert.equal((await checkScores(db)).balls, 2);
      assert.equal((await player.next()).sequence, 3);
      assert.equal((await checkScores(db)).balls, 3);
      t.diagnostic(`ended ${seconds.toFixed(1)} s after the signal`);
    }));

  test("a read of the full records that is too slow to finish saves nothing", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const { player, before, server, code, seconds } = await stopDuringFullRead(db, 8000);
      assert.equal(code, 1, server.output);
      assert.match(server.output, /stopped before everything had finished/);
      assert.deepEqual([server.played, server.asked], [[], []]);
      assert.ok(seconds >= 4.9 && seconds <= 7, `the server ended after ${seconds} s`);
      for (const name of ["matches", "innings", "deliveries", "commentaries", "simulations"]) {
        assert.deepEqual((await readAll(db))[name], before[name], `${name} was half saved`);
      }
      const turn = await waitFor(() => player.next().catch(() => null), 130000, "the next ball");
      assert.equal(turn.sequence, 2);
      assert.equal((await checkScores(db)).balls, 2);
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
    await started(server);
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
      assert.ok(seconds >= 4.9 && seconds <= 7, `the server ended after ${seconds} s`);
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

  // ---- Live updates ----

  // A viewer of a real server. "last" is the newest ball that it already has.
  const connectViewer = async ({ port }, last) => {
    const socket = new WebSocket(`ws://${LOCAL}:${port}/ws`);
    const viewer = { updates: [], others: [], code: undefined };
    viewer.balls = () => viewer.updates.flatMap(({ deliveries }) => deliveries);
    socket.on("open", () =>
      socket.send(JSON.stringify({ type: "subscribe", match: "demo", ...last }))
    );
    socket.on("message", (data) => {
      const message = JSON.parse(data);
      if (message.type === "subscribed") viewer.start = message;
      else (message.type === "update" ? viewer.updates : viewer.others).push(message);
    });
    socket.on("error", (error) => (viewer.error = error));
    socket.on("close", (code) => (viewer.code = code));
    await waitFor(() => viewer.start ?? viewer.error, 15000, "the viewer is subscribed");
    assert.equal(viewer.error, undefined);
    return viewer;
  };
  const loadBalls = async ({ port }, match, { from, to }) => {
    const query = `after=${from - 1}&limit=${to - from + 1}`;
    const url = `http://${LOCAL}:${port}/api/matches/${match}/deliveries?${query}`;
    const answer = await fetch(url, { signal: AbortSignal.timeout(10000) });
    assert.equal(answer.status, 200);
    return (await answer.json()).deliveries;
  };
  // Each ball once, in order, and as it is stored.
  const checkBalls = async (db, balls, from) => {
    const fields = ["sequence", "overNumber", "ballNumber", "runs", "extras", "isWicket"];
    const pick = (ball) => fields.map((field) => ball[field]);
    const stored = (await read(db, "deliveries")).slice(from - 1, from - 1 + balls.length);
    assert.deepEqual(balls.map(({ sequence }) => sequence), balls.map((_, i) => from + i));
    assert.deepEqual(balls.map(pick), stored.map(pick));
  };

  test("viewers of two servers get every ball, and can change the server", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const servers = [startServer(), startServer()];
      for (const server of servers) await started(server);
      const viewers = await Promise.all(servers.map((server) => connectViewer(server)));
      for (const viewer of viewers) {
        await waitFor(() => viewer.balls().length >= 5, 40000, "5 live balls");
      }
      // The server that saves the balls is stopped, so the other one must take over.
      if (servers[1].played.length > servers[0].played.length) {
        servers.reverse();
        viewers.reverse();
      }
      servers[0].child.send("signal");
      assert.equal(await servers[0].ended, 0, servers[0].output);
      await waitFor(() => viewers[0].code, 2000, "the viewer is told");
      assert.equal(viewers[0].code, 1001);

      const matchId = viewers[0].updates[0].matchId;
      const { sequence: after } = viewers[0].balls().at(-1);
      const [, other] = servers;
      const back = await connectViewer(other, { matchId, after });
      const { missed } = back.start;
      const loaded = missed ? await loadBalls(other, matchId, missed) : [];
      await waitFor(() => back.balls().length >= 3, 20000, "3 more live balls");
      other.child.send("signal");
      assert.equal(await other.ended, 0, other.output);
      await waitFor(() => viewers[1].code && back.code, 2000, "the viewers are told");
      assert.deepEqual([viewers[1].code, back.code], [1001, 1001]);

      const { matches, balls } = await checkScores(db);
      assert.equal(matches.length, 1);
      const all = [...viewers[0].balls(), ...loaded, ...back.balls()];
      await checkBalls(db, all, viewers[0].start.lastSequence + 1);
      await checkBalls(db, viewers[1].balls(), viewers[1].start.lastSequence + 1);
      assert.equal(all.at(-1).sequence, balls);
      assert.equal(viewers[1].balls().at(-1).sequence, balls);
      assert.deepEqual([...viewers, back].flatMap(({ others }) => others), []);

      // Each ball was saved by one of the servers, and viewers of the other got it too.
      const played = servers.map((server) => server.played);
      const numbers = played.flat().sort((a, b) => a - b);
      assert.deepEqual(numbers, Array.from({ length: balls }, (_, i) => i + 1));
      const fromOther = servers.map(({ played: own }, i) =>
        viewers[i].balls().filter(({ sequence }) => !own.includes(sequence)).length
      );
      assert.ok(fromOther[1] >= 3, "too few balls came from the other server");
      assert.ok(played.every((own) => own.length > 0), "one server never saved a ball");
      t.diagnostic(
        `${balls} balls, saved by the servers: ${played.map((own) => own.length).join(" and ")}; ` +
          `live from the other server: ${fromOther.join(" and ")}; with REST: ${loaded.length}`
      );
    }));

  // MongoDB saves a commit at once, but does not say so until this is switched off. It
  // concerns every connection, so nothing else may be written meanwhile.
  const holdAnswers = (mode) =>
    control.db("admin").command({ configureFailPoint: "hangBeforeWaitingForWriteConcern", mode });

  // A server is stopped as soon as it has asked MongoDB to save ball 2. "hold" makes MongoDB
  // slow, and "release" ends that. All times are counted from that request.
  const stopDuringCommit = async (t, db, { hold, release = async () => {} }) => {
    await fastPlayer(CAUGHT).next();
    const change = { $set: { nextBallAt: new Date(0) } };
    await db.collection("simulations").updateOne({}, change);
    const before = await readAll(db);
    const server = startServer({ waits: true });
    await started(server);
    const viewer = await connectViewer(server);
    assert.equal(viewer.start.lastSequence, 1);
    let savedAt;
    try {
      await hold();
      server.child.send("play");
      await waitFor(() => server.asked.length > 0, 10000, "the commit begins");
      server.child.send("signal");
      const [askedAt] = server.asked;
      // Looks at the database until the ball is there, or the transaction has ended without it.
      const watching = (async () => {
        while (Date.now() < askedAt + 10000 || (await openTransactions()) > 0) {
          if (await db.collection("deliveries").countDocuments({ sequence: 2 })) {
            savedAt = Date.now();
            return;
          }
          assert.ok(Date.now() < askedAt + 130000, "the transaction did not end");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      })();
      await server.ended;
      await release(askedAt);
      await watching;
      await waitFor(async () => (await openTransactions()) === 0, 130000, "no open transaction");
    } finally {
      await holdAnswers("off");
      await setFailure("off");
    }
    await waitFor(() => viewer.code, 2000, "the viewer is told");
    const after = (time) => time && (time - server.asked[0]) / 1000;
    const times = {
      signal: after(server.signalAt),
      confirmed: after(server.confirmed[0]),
      "gave up": after(server.gaveUp[0]),
      saved: after(savedAt),
      end: after(server.endedAt),
    };
    const shutdown = times.end - times.signal;
    const shown = Object.entries({ ...times, shutdown }).map(
      ([name, time]) => `${name} ${time === undefined ? "never" : `${time.toFixed(2)} s`}`
    );
    t.diagnostic(`after the commit was asked for: ${shown.join(", ")}`);
    assert.equal(viewer.code, 1001);
    assert.deepEqual(viewer.others, []);
    assert.ok(times.signal < 1, "the shutdown began too late to prove anything");
    assert.ok(shutdown <= 7, `the shutdown took ${shutdown} s`);
    return { server, viewer, before, times, shutdown };
  };
  const openTransactions = async () =>
    (await control.db("admin").command({ serverStatus: 1 })).transactions.currentOpen;

  // Ball 2 is saved completely or not at all, and a new server goes on from there.
  const checkContinues = async (t, db, { viewer, before, times }) => {
    const { matches, balls } = await checkScores(db);
    assert.equal(balls, times.saved === undefined ? 1 : 2);
    if (balls === 1) {
      const now = await readAll(db);
      for (const name of ["matches", "innings", "deliveries", "commentaries", "simulations"]) {
        assert.deepEqual(now[name], before[name], `${name} was half saved`);
      }
    }
    const server = startServer();
    await started(server);
    const matchId = String(matches[0]._id);
    const after = viewer.balls().at(-1)?.sequence ?? 1;
    const back = await connectViewer(server, { matchId, after });
    const { missed } = back.start;
    const loaded = missed ? await loadBalls(server, matchId, missed) : [];
    await waitFor(() => back.balls().length >= 2, 20000, "2 more live balls");
    server.child.send("signal");
    assert.equal(await server.ended, 0, server.output);
    await checkBalls(db, [...viewer.balls(), ...loaded, ...back.balls()], 2);
    assert.equal((await checkScores(db)).matches.length, 1);
    t.diagnostic(`ball 2 was ${balls === 2 ? "saved" : "not saved"}; the match went on correctly`);
  };
  // Only one commit. Another one, of the last look for new balls, must not wait as well.
  const holdCommit = (blockTimeMS) => () =>
    setFailure(
      { times: 1 },
      { failCommands: ["commitTransaction"], blockConnection: true, blockTimeMS }
    );

  test("a ball that is confirmed 4 s into the shutdown still reaches viewers", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const result = await stopDuringCommit(t, db, { hold: holdCommit(4000) });
      const { server, viewer, times } = result;
      assert.equal(server.code, 0, server.output);
      assert.ok(times.confirmed >= 3.9 && times.confirmed <= times.end);
      assert.deepEqual(viewer.balls().map(({ sequence }) => sequence), [2]);
      await checkContinues(t, db, result);
    }));

  test("a commit that begins too late for the shutdown is not waited for", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const result = await stopDuringCommit(t, db, { hold: holdCommit(10000) });
      const { server, viewer, times, shutdown } = result;
      assert.deepEqual([server.code, times.confirmed], [1, undefined], server.output);
      assert.match(server.output, /stopped before everything had finished/);
      assert.ok(shutdown >= 4.9, `the shutdown took only ${shutdown} s`);
      assert.ok(times.saved === undefined || times.saved > times.end);
      assert.deepEqual(viewer.updates, []);
      await checkContinues(t, db, result);
    }));

  test("a saved ball whose confirmation comes too late is not lost", { skip }, (t) =>
    withDatabase(t, async (db) => {
      const release = async (askedAt) => {
        const rest = askedAt + 10000 - Date.now();
        await new Promise((resolve) => setTimeout(resolve, rest));
        await holdAnswers("off");
      };
      const hold = () => holdAnswers("alwaysOn");
      const result = await stopDuringCommit(t, db, { hold, release });
      const { server, viewer, times, shutdown } = result;
      assert.deepEqual([server.code, times.confirmed], [1, undefined], server.output);
      assert.ok(shutdown >= 4.9, `the shutdown took only ${shutdown} s`);
      // Otherwise MongoDB did not do what this test is about.
      assert.ok(times.saved < 2, `the ball was saved after ${times.saved} s`);
      // A regular look may have found it, because it really is saved.
      assert.ok(viewer.balls().length <= 1);
      t.diagnostic(`the viewer got ${viewer.balls().length} ball before the end`);
      await checkContinues(t, db, result);
    }));

  // ---- Traffic ----

  test("the traffic of a whole match", { skip }, (t) =>
    withDatabase(t, async (db) => {
      await mongoose.connection.close();
      await openApp(db.databaseName, {
        ...{ autoCreate: false, autoIndex: false, monitorCommands: true },
      });
      // A turn is a transaction that begins by claiming the simulation record. All else
      // here comes from the follower.
      const HEADER = 21; // bytes that MongoDB's protocol adds to each message
      const turns = new Set();
      const open = new Map();
      const empty = () => ({ commands: 0, toDatabase: 0, fromDatabase: 0 });
      let now = { simulator: empty(), follower: empty() };
      const client = mongoose.connection.getClient();
      client.on("commandStarted", ({ requestId, command }) => {
        const key = `${command.lsid?.id.toString("hex")} ${command.txnNumber}`;
        if (command.findAndModify === "simulations") turns.add(key);
        const own = now[turns.has(key) ? "simulator" : "follower"];
        own.commands++;
        own.toDatabase += BSON.calculateObjectSize(command) + HEADER;
        open.set(requestId, own);
      });
      client.on("commandSucceeded", ({ requestId, reply }) => {
        open.get(requestId).fromDatabase += BSON.calculateObjectSize(reply) + HEADER;
        open.delete(requestId);
      });

      let arrived;
      const problems = [];
      const follower = createFollower({
        onEvent: (event) => (event.type === "update" ? arrived(event) : problems.push(event)),
        logError: (line) => problems.push(line),
      });
      await follower.start();
      const network = async () => (await control.db("admin").command({ serverStatus: 1 })).network;
      const player = fastPlayer(seeded(3));
      const balls = [];
      const before = await network();
      for (let turn; !turn?.isMatchOver; ) {
        now = { simulator: empty(), follower: empty() };
        const update = new Promise((resolve) => {
          arrived = resolve;
        });
        turn = await player.next();
        follower.wake(); // as server.js does it
        assert.equal((await update).to, turn.sequence);
        balls.push(now);
      }
      const after = await network();
      await ends(follower.stop());
      assert.deepEqual([problems, open.size], [[], 0]);
      assert.equal((await checkScores(db)).balls, balls.length);

      const show = (label, list) => {
        for (const who of ["simulator", "follower"]) {
          const mean = (field) =>
            Math.round(list.reduce((sum, ball) => sum + ball[who][field], 0) / list.length);
          t.diagnostic(
            `${label}, ${who}: ${mean("commands")} commands, ${mean("fromDatabase")} bytes from ` +
              `MongoDB, ${mean("toDatabase")} to it`
          );
        }
      };
      const middle = Math.floor(balls.length / 2);
      t.diagnostic(`${balls.length} balls. Bytes for one ball, on average:`);
      show("balls 2 to 11", balls.slice(1, 11));
      show(`balls ${middle - 4} to ${middle + 5}`, balls.slice(middle - 5, middle + 5));
      show("last 10 balls", balls.slice(-10));
      show("whole match", balls);

      // Without the short text, the simulator needed about 70000 bytes for each of these.
      for (const { simulator } of balls.slice(-10)) {
        const bytes = simulator.fromDatabase + simulator.toDatabase;
        assert.ok(bytes < 25000, `one ball needed ${bytes} bytes`);
      }

      // MongoDB counts by itself, and also counts what this test asks it and what the driver
      // sends in the background. That is a larger part now that a ball needs less.
      const total = (field) =>
        balls.reduce((sum, { simulator, follower: own }) => sum + simulator[field] + own[field], 0);
      const ratios = [
        total("fromDatabase") / Number(after.bytesOut - before.bytesOut),
        total("toDatabase") / Number(after.bytesIn - before.bytesIn),
      ];
      t.diagnostic(`counted here, compared with MongoDB's own counters: ${ratios.join(" and ")}`);
      for (const ratio of ratios) assert.ok(ratio > 0.8 && ratio < 1.1, String(ratio));
    }));
  // Only so that a test cannot hang.
  const ends = (promise) =>
    Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(reject, 10000, new Error("It did not end")).unref()),
    ]);
}
