// Tests the score, delivery and commentary endpoints against a real MongoDB on this
// computer. Skipped unless TEST_MONGODB_URI is set, and it refuses any address that is not
// local. simulator.db.test.js explains how to start a temporary MongoDB for it.
//
// Run only this file while TEST_MONGODB_URI is set: the other database tests start the
// seed script.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
require("dotenv").config = () => ({ parsed: {} }); // these tests must never load .env

const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const mongoose = require("mongoose");

const { MongoClient, Collection, Db, BSON, Long, Decimal128, Double } = mongoose.mongo;
const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const ADDRESS = uri && `127.0.0.1:${new URL(uri).port}`;
const SET_NAME = /^krikbuzz-tests-\w+$/;
const DATABASE_NAME = /^scoretest_[0-9a-f]{24}$/;
const APP_NAME = `score-test-${newId()}`; // commits are held back only for this name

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

// ---- The app ----

const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const { playTurn } = require("../simulator/playTurn");
const { DEMO_TEAMS } = require("../simulator/demoData");
const { prepareSimulator } = require("../scripts/prepareSimulator");

const app = express();
app.use("/api/matches", require("../routes/matchRoutes"));
app.use(require("../middleware/errorHandler"));

let server;
let control; // a second connection, to look at the database from outside the app
let logged = [];
const realConsoleError = console.error;
test.before(async () => {
  if (skip) return;
  control = new MongoClient(uri.replace("localhost", "127.0.0.1"), { directConnection: true });
  await control.connect();
  const { setName, me } = await control.db("admin").command({ hello: 1 });
  assert.ok(SET_NAME.test(setName) && me === ADDRESS, "This is not a temporary test MongoDB");
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
  console.error = (...args) => logged.push(args.join(" "));
});
test.after(async () => {
  console.error = realConsoleError;
  server?.close();
  await mongoose.connection.close();
  await control?.close();
});

const databaseNames = async () => {
  const { databases } = await control.db("admin").admin().listDatabases();
  return databases.map(({ name }) => name);
};

let commands = []; // every command of the app, with its size and the size of the answer
const HEADER = 21; // bytes that MongoDB's protocol adds to each message

// Gives "work" a new, prepared database, and removes only that one afterwards.
const withDatabase = async (work) => {
  const name = `scoretest_${newId()}`;
  assert.ok(!(await databaseNames()).includes(name));
  current = name;
  // Like the app's own connection, but it cannot go to any other server.
  await mongoose.connection.openUri(uri.replace("localhost", "127.0.0.1"), {
    ...{ dbName: name, directConnection: true, appName: APP_NAME, monitorCommands: true },
    ...{ autoCreate: false, autoIndex: false },
  });
  const client = mongoose.connection.getClient();
  const sent = new Map();
  client.on("commandStarted", ({ requestId, commandName, command }) => {
    const entry = { name: commandName, command, sent: BSON.calculateObjectSize(command) + HEADER };
    sent.set(requestId, entry);
    commands.push(entry);
  });
  client.on("commandSucceeded", ({ requestId, reply }) => {
    sent.get(requestId).received = BSON.calculateObjectSize(reply) + HEADER;
  });
  const db = control.db(name);
  try {
    // The same as "npm run prepare-simulator -- --apply" with the answer "yes".
    assert.equal(await prepareSimulator({ confirm: async () => true, log: () => {} }), true);
    await work(db);
  } finally {
    await holdCommits(0);
    await mongoose.connection.close();
    assert.ok(name === current && db.databaseName === name);
    await db.dropDatabase();
    assert.ok(!(await databaseNames()).includes(name));
    current = undefined;
  }
};

// Makes MongoDB itself wait before each commit of the app. 0 stops this.
const holdCommits = (blockTimeMS) =>
  control.db("admin").command({
    configureFailPoint: "failCommand",
    mode: blockTimeMS ? "alwaysOn" : "off",
    ...(blockTimeMS && {
      data: {
        ...{ failCommands: ["commitTransaction"], appName: APP_NAME },
        ...{ blockConnection: true, blockTimeMS },
      },
    }),
  });

const get = async (path) => {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/matches${path}`);
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), size: Buffer.byteLength(text) };
};
const getOk = async (path) => {
  const { status, body } = await get(path);
  assert.equal(status, 200, `${path} ${logged.at(-1)}`);
  return body;
};
const isDamaged = async (path) => {
  logged = [];
  const { status, body } = await get(path);
  if (status === 200) return false;
  const message = "Something went wrong. Please try again later.";
  assert.deepEqual([status, body], [500, { message }], path);
  assert.equal(logged.length, 1);
  return true;
};

// ---- Playing and reading ----

const seeded = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const CAUGHT = () => 0.963; // always a catch, so an innings has 10 balls
// Plays without waiting: the time that playTurn sees moves on by 2.5 s for each turn.
const fastPlayer = (random) => {
  let time = Date.now() + 1000;
  return () => {
    time += 2500;
    return playTurn({ clock: () => time, random });
  };
};
const playMatch = async (play) => {
  for (;;) {
    const turn = await play();
    if (turn.isMatchOver) return turn;
  }
};

const read = (db, name, filter = {}) =>
  db.collection(name).find(filter).sort({ sequence: 1, inningsNumber: 1, _id: 1 }).toArray();
// Everything in the database, exactly as stored.
const readAll = async (db) => {
  const result = {};
  for (const { name } of await db.listCollections().toArray()) {
    const docs = await db.collection(name).find().sort({ _id: 1 }).toArray();
    result[name] = docs.map((doc) => Buffer.from(BSON.serialize(doc)).toString("hex"));
  }
  return result;
};
const json = (value) => JSON.parse(JSON.stringify(value));
const numbersOf = (list) => list.map(({ sequence }) => sequence);
const upTo = (last) => Array.from({ length: last }, (_, index) => index + 1);
const FIELDS = {
  deliveries: [
    ...["sequence", "overNumber", "ballNumber", "batter", "nonStriker", "bowler", "runs"],
    ...["extras", "extraType", "isWicket", "wicketType", "dismissedPlayer", "isLegalDelivery"],
  ],
  commentary: ["_id", "sequence", "overNumber", "ballNumber", "eventType", "text"],
};
const chosen = (fields, docs) =>
  json(docs.map((doc) => Object.fromEntries(fields.map((field) => [field, doc[field]]))));

// Compares the score with the stored records, read over the other connection.
const NAMES = new Map(
  DEMO_TEAMS.flatMap(({ players }) => players.map(({ _id, name }) => [_id, name]))
);
const checkScore = async (db, id) => {
  const { match, innings, current: now, lastSequence } = await getOk(`/${id}/score`);
  const [stored] = await read(db, "matches", { _id: new mongoose.Types.ObjectId(id) });
  const allInnings = await read(db, "innings", { match: stored._id });
  const fields = ["inningsNumber", "battingTeam", "bowlingTeam", "runs", "wickets", "overs"];
  fields.push("balls", "extras", "status");
  const expected = chosen(fields, allInnings).map((values, index) => ({
    inningsId: String(allInnings[index]._id),
    ...values,
  }));
  assert.deepEqual(innings, expected);
  const newest = json(allInnings.at(-1));
  const person = (_id) => _id && { _id, name: NAMES.get(_id) };
  assert.deepEqual(now, {
    inningsNumber: stored.currentInnings,
    striker: person(newest.striker),
    nonStriker: person(newest.nonStriker),
    bowler: person(newest.bowler),
    freeHit: newest.freeHit,
    target: stored.currentInnings === 2 ? allInnings[0].runs + 1 : null,
  });
  const balls = await db.collection("deliveries").countDocuments({ match: stored._id });
  assert.equal(lastSequence, balls);
  assert.deepEqual([match.status, match.result], [stored.status, stored.result]);
  assert.deepEqual([match.team1.name, match.team2.name], ["Demo Comets", "Demo Rockets"]);
  assert.deepEqual(await getOk("/demo"), { match });
  assert.deepEqual(await getOk(`/${id}`), { match });
  return { match, current: now };
};

// ---- Query plans ----

// Every step of a plan, from any depth.
const stepsOf = (plan) => {
  if (plan === null || typeof plan !== "object") return [];
  const inner = Object.values(plan).flatMap(stepsOf);
  return typeof plan.stage === "string" ? [plan, ...inner] : inner;
};
// Asks MongoDB how it runs a command that an endpoint really sent.
const explain = async (db, { name, command }) => {
  const parts = ["filter", "projection", "sort", "limit"];
  const query = Object.fromEntries(
    Object.entries(command).filter(([part]) => parts.includes(part) || part === name)
  );
  const result = await db.command({ explain: query, verbosity: "executionStats" });
  const steps = stepsOf(result);
  const stats = result.executionStats;
  return {
    stages: [...new Set(steps.map(({ stage }) => stage))],
    indexes: [...new Set(steps.map(({ indexName }) => indexName).filter(Boolean))],
    usedDisk: steps.some(({ usedDisk }) => usedDisk),
    records: stats.totalDocsExamined,
    keys: stats.totalKeysExamined,
    returned: stats.nReturned,
  };
};
const readsOf = async (path) => {
  commands = [];
  const { status, size, body } = await get(path);
  assert.equal(status, 200);
  return { size, body, reads: commands };
};

// ---- Tests ----

test("the guard refuses every other database", { skip }, () =>
  withDatabase(async (db) => {
    for (const name of ["krikbuzz", "test", "admin", `scoretest_${newId()}`]) {
      const other = control.db(name);
      assert.throws(() => other.collection("x").insertOne({}), /STOPPED/);
      assert.throws(() => other.dropDatabase(), /STOPPED/);
    }
    const remote = new MongoClient("mongodb://tests-must-not-connect.invalid");
    assert.throws(() => remote.db(current).collection("x").insertOne({}), /STOPPED/);
    await db.collection("allowed").insertOne({});
  }));

test("MongoDB has the unique index, and refuses a repeated delivery", { skip }, () =>
  withDatabase(async (db) => {
    const play = fastPlayer(CAUGHT);
    for (let ball = 0; ball < 5; ball++) await play();
    const indexes = await db.collection("deliveries").indexes();
    const index = indexes.find(({ name }) => name === "match_1_sequence_1");
    assert.deepEqual([index.key, index.unique], [{ match: 1, sequence: 1 }, true]);

    const [ball] = await read(db, "deliveries", { sequence: 3 });
    const before = await readAll(db);
    // The same number in another type is the same number for the index.
    for (const sequence of [3, Long.fromNumber(3), new Double(3), Decimal128.fromString("3")]) {
      const copy = { ...ball, _id: newId(), sequence };
      await assert.rejects(db.collection("deliveries").insertOne(copy), { code: 11000 });
      copy._id = newId();
      await assert.rejects(Delivery.collection.insertOne(copy), { code: 11000 });
    }
    const change = { $set: { sequence: 3 } };
    await assert.rejects(db.collection("deliveries").updateOne({ sequence: 4 }, change), {
      code: 11000,
    });
    assert.deepEqual(await readAll(db), before);
    const page = await getOk(`/${ball.match}/deliveries`);
    assert.deepEqual(numbersOf(page.deliveries), upTo(5));
  }));

test("the score is right after every ball, and before the first match", { skip }, (t) =>
  withDatabase(async (db) => {
    assert.equal((await get("/demo")).status, 404);
    const play = fastPlayer(seeded(3));
    const seen = { betweenOvers: 0, targets: 0, balls: 0 };
    for (let turn; !turn?.isMatchOver; ) {
      turn = await play();
      const { match, current: now } = await checkScore(db, turn.match);
      assert.equal(match.status, turn.isMatchOver ? "completed" : "live");
      seen.balls++;
      if (!now.bowler) seen.betweenOvers++;
      if (now.target) seen.targets++;
    }
    assert.ok(seen.betweenOvers > 20 && seen.targets > 20);
    t.diagnostic(JSON.stringify(seen));
  }));

test("stored matches: paging, query plans, traffic, and nothing is changed", { skip }, (t) =>
  withDatabase(async (db) => {
    const play = fastPlayer(seeded(5));
    await playMatch(play);
    const { match: id, sequence: last } = await playMatch(play);
    for (let ball = 0; ball < 30; ball++) await play(); // a third match, still live
    const _id = new mongoose.Types.ObjectId(id);
    const stored = {
      deliveries: await read(db, "deliveries", { match: _id }),
      commentary: await read(db, "commentaries", { match: _id }),
    };
    const total = await db.collection("deliveries").countDocuments();
    assert.ok(total > last * 1.5);
    const before = await readAll(db);

    await t.test("every page size shows every record once, in order", async () => {
      for (const limit of [1, 7, 20, 100]) {
        const lists = { deliveries: [], commentary: [], older: [] };
        for (let after = 0, hasMore = true; hasMore; ) {
          const page = await getOk(`/${id}/deliveries?after=${after}&limit=${limit}`);
          assert.ok(page.nextAfter > after);
          lists.deliveries.push(...page.deliveries);
          ({ nextAfter: after, hasMore } = page);
        }
        lists.commentary.push(...(await getOk(`/${id}/commentary?before=1`)).commentary);
        for (let after = 0; after < last; ) {
          const page = await getOk(`/${id}/commentary?after=${after}&limit=${limit}`);
          assert.ok(page.nextAfter > after);
          lists.commentary.push(...page.commentary);
          after = page.nextAfter;
        }
        for (let before = last + 1; before !== null; ) {
          const page = await getOk(`/${id}/commentary?before=${before}&limit=${limit}`);
          assert.ok(page.nextBefore === null || page.nextBefore < before);
          lists.older.unshift(...page.commentary);
          before = page.nextBefore;
        }
        const texts = chosen(FIELDS.commentary, stored.commentary);
        assert.deepEqual(lists.commentary, texts);
        assert.deepEqual(lists.older, texts);
        const balls = chosen(FIELDS.deliveries, stored.deliveries);
        assert.deepEqual(chosen(FIELDS.deliveries, lists.deliveries), balls);
        assert.deepEqual(
          lists.deliveries.map(({ inningsId }) => inningsId),
          stored.deliveries.map(({ innings }) => String(innings))
        );
      }
      assert.deepEqual(numbersOf(stored.deliveries), upTo(last));
    });

    await t.test("each query uses an index and reads only its own page", async (t) => {
      const history = "match_1_sequence_1";
      const cases = {
        "deliveries": [history, "deliveries"],
        "deliveries?after=100&limit=100": [history, "deliveries"],
        [`deliveries?after=${last - 5}`]: [history, "deliveries"],
        [`deliveries?after=${last}`]: [history, "deliveries"],
        "commentary": [history, "commentary"],
        "commentary?before=120&limit=100": [history, "commentary"],
        "commentary?after=100&limit=7": [history, "commentary"],
        [`commentary?after=${last}`]: [history, "commentary"],
        "score": ["match_1_inningsNumber_1", "innings"],
      };
      for (const [path, [indexName, list]] of Object.entries(cases)) {
        const { reads, body } = await readsOf(`/${id}/${path}`);
        const query = reads.find(({ command }) =>
          ["deliveries", "commentaries", "innings"].includes(command.find)
        );
        const plan = await explain(db, query);
        t.diagnostic(`${path}: ${JSON.stringify(plan)}`);
        assert.deepEqual(plan.indexes, [indexName], path);
        assert.ok(!plan.stages.includes("COLLSCAN"), path);
        assert.equal(plan.returned, body[list].length, path);
        assert.equal(plan.records, body[list].length, path); // nothing is read in vain
        assert.ok(plan.keys <= body[list].length + 1, path);
        assert.equal(plan.usedDisk, false);
        // The teams, players and the match are found by their IDs.
        for (const other of reads.filter((entry) => entry !== query)) {
          const { stages, records } = await explain(db, other);
          assert.ok(!stages.includes("COLLSCAN"), `${path} ${other.command.find}`);
          assert.ok(records <= 3, `${path} ${other.command.find} ${records}`);
        }
      }
    });

    await t.test("the traffic of each request", async (t) => {
      const paths = {
        "/demo": 4,
        [`/${id}/score`]: 5,
        [`/${id}/deliveries`]: 2,
        [`/${id}/deliveries?limit=100`]: 2,
        [`/${id}/deliveries?after=${last - 1}`]: 2,
        [`/${id}/deliveries?after=${last}`]: 2,
        [`/${id}/commentary`]: 2,
        // MongoDB sends at most 101 records at first, so the driver asks for the rest.
        [`/${id}/commentary?limit=100`]: 3,
        [`/${id}/commentary?after=${last - 1}`]: 2,
        [`/${id}/commentary?after=${last}`]: 2,
        "?isDemo=true": 4,
      };
      for (const [path, most] of Object.entries(paths)) {
        const { reads, size } = await readsOf(path);
        assert.equal(reads.length, most, `${path}: ${reads.map(({ name }) => name)}`);
        const sum = (field) => reads.reduce((bytes, entry) => bytes + entry[field], 0);
        const label = path.replace(id, "ID").replace(last, "LAST").replace(last - 1, "LAST-1");
        t.diagnostic(
          `${label}: ${reads.length} commands, ${sum("received")} bytes from MongoDB, ` +
            `${sum("sent")} to it, ${size} bytes of JSON`
        );
      }
    });

    assert.deepEqual(await readAll(db), before);
  }));

test("the match filters work on records without the fields", { skip }, () =>
  withDatabase(async (db) => {
    const [team1, team2] = DEMO_TEAMS.map(({ record }) => new mongoose.Types.ObjectId(record._id));
    const add = (venue, day, more) =>
      db.collection("matches").insertOne({
        ...{ team1, team2, format: "T20", venue, status: "live" },
        startTime: new Date(`2026-12-${day}T10:00:00Z`),
        ...more,
      });
    await add("Demo", 20, { isSimulated: true, isDemo: true });
    await add("Admin", 19, { isSimulated: true, isDemo: false });
    await add("Real", 18, { isSimulated: false, isDemo: false });
    await add("Old", 17);
    await add("Text", 16, { isSimulated: "false", isDemo: "true" });
    const cases = {
      "": ["Demo", "Admin", "Real", "Old", "Text"],
      "?isSimulated=true": ["Demo", "Admin", "Old", "Text"],
      "?isSimulated=false": ["Real"],
      "?isDemo=true": ["Demo"],
      "?isDemo=false": ["Admin", "Real", "Old", "Text"],
      "?isSimulated=true&isDemo=false&limit=1&page=2": ["Old"],
    };
    for (const [query, venues] of Object.entries(cases)) {
      const { matches } = await getOk(query);
      assert.deepEqual(matches.map(({ venue }) => venue), venues, query);
    }
  }));

test("damaged records give a safe 500, and other number types are read", { skip }, () =>
  withDatabase(async (db) => {
    const { match: id, sequence: last } = await playMatch(fastPlayer(CAUGHT));
    const _id = new mongoose.Types.ObjectId(id);
    assert.equal(last, 20);
    const page = { deliveries: "after=4&limit=4", commentaries: "after=4&limit=4" };
    const pathOf = (name) =>
      `/${id}/${name === "deliveries" ? name : "commentary"}?${page[name]}`;

    const put = async (name, doc) => {
      await db.collection(name).deleteOne({ _id: doc._id });
      await db.collection(name).insertOne(doc);
    };
    for (const name of ["deliveries", "commentaries"]) {
      const [good] = await read(db, name, { match: _id, sequence: 6 });
      const check = async (isWrong, change, label) => {
        await put(name, { ...good, ...change });
        assert.equal(await isDamaged(pathOf(name)), isWrong, `${name} ${label}`);
      };
      for (const value of ["6", 6.5, null, true, -6, 600, Decimal128.fromString("6")]) {
        await check(true, { sequence: value }, String(value));
      }
      await check(false, { sequence: Long.fromNumber(6) }, "64-bit");
      await check(false, { sequence: new Double(6) }, "double");

      await db.collection(name).deleteOne({ _id: good._id });
      assert.ok(await isDamaged(pathOf(name)));
      const { sequence, ...without } = good;
      await db.collection(name).insertOne(without);
      assert.ok(await isDamaged(pathOf(name)));
      await check(false, {}, "good again");
    }

    // The commentary index is not unique, so MongoDB allows these.
    const texts = db.collection("commentaries");
    const [text] = await read(db, "commentaries", { match: _id, sequence: 6 });
    const more = [];
    const addText = async (values) => {
      more.push(newId());
      await texts.insertOne({ ...text, ...values, _id: more.at(-1) });
    };
    await addText({});
    assert.ok(await isDamaged(pathOf("commentaries"))); // the same text twice
    await texts.deleteOne({ _id: more[0] });
    for (const extra of ["a", "b", "c"]) await addText({ text: extra });
    assert.ok(!(await isDamaged(pathOf("commentaries"))));
    await addText({ text: "d" });
    assert.ok(await isDamaged(pathOf("commentaries"))); // five
    await texts.deleteMany({ _id: { $in: more } });
    for (const damage of [{ text: "" }, { eventType: "odd" }, { eventType: "matchResult" }]) {
      await texts.updateOne({ _id: text._id }, { $set: damage });
      assert.ok(await isDamaged(pathOf("commentaries")));
      await put("commentaries", text);
    }

    const matches = db.collection("matches");
    const paths = ["score", "deliveries", "commentary"].map((name) => `/${id}/${name}`);
    const checkCount = async (isWrong, deliveryCount) => {
      await matches.updateOne({ _id }, { $set: { deliveryCount } });
      for (const path of paths) {
        assert.equal(await isDamaged(path), isWrong, `${path} ${deliveryCount}`);
      }
    };
    const bad = [true, false, "20", null, -1, 1.5, new Date(20), Decimal128.fromString("20")];
    for (const value of bad) await checkCount(true, value);
    await checkCount(false, Long.fromNumber(20));
    await checkCount(false, new Double(20));
    await matches.updateOne({ _id }, { $unset: { deliveryCount: 1 } });
    for (const path of paths) assert.ok(await isDamaged(path));
    await matches.updateOne({ _id }, { $set: { deliveryCount: 18 } }); // too low
    assert.ok(await isDamaged(`/${id}/deliveries?after=18`));
    assert.ok(await isDamaged(`/${id}/commentary`));
    await checkCount(false, 20);
  }));

// Plays a ball after the match was read, and just before "Model" is read.
const beforeReading = (Model, work) => {
  const { collection } = Model;
  const find = collection.find.bind(collection);
  let isWaiting = true;
  collection.find = (filter, options) => {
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
    delete collection.find;
    assert.equal(isWaiting, false);
  };
};

test("a ball saved between two reads leaves no gap and no false error", { skip }, () =>
  withDatabase(async (db) => {
    const play = fastPlayer(CAUGHT);
    for (const [path, Model] of [["deliveries", Delivery], ["commentary", Commentary]]) {
      let turn = await play();
      const id = turn.match;
      const seen = path === "commentary" ? (await getOk(`/${id}/commentary?before=1`))[path] : [];
      for (let after = 0; ; ) {
        const isOver = turn.isMatchOver;
        const restore = isOver
          ? () => {}
          : beforeReading(Model, async () => {
              turn = await play();
            });
        const page = await getOk(`/${id}/${path}?after=${after}`);
        restore();
        assert.equal(page.lastSequence, turn.sequence - (isOver ? 0 : 1));
        seen.push(...page[path]);
        after = page.nextAfter;
        if (isOver) break;
      }
      const name = path === "commentary" ? "commentaries" : path;
      const stored = await read(db, name, { match: new mongoose.Types.ObjectId(id) });
      assert.deepEqual(chosen(FIELDS[path], seen), chosen(FIELDS[path], stored));
      assert.equal(turn.sequence, 20);
    }

    let turn = await play();
    const changes = [];
    while (!turn.isMatchOver) {
      const restore = beforeReading(Innings, async () => {
        turn = await play();
      });
      const score = await getOk(`/${turn.match}/score`);
      restore();
      assert.equal(score.lastSequence, turn.sequence - 1);
      assert.equal(score.current.inningsNumber, score.innings.at(-1).inningsNumber);
      if (score.current.inningsNumber !== score.match.currentInnings) changes.push(turn.sequence);
    }
    assert.deepEqual(changes, [10]); // the innings break
  }));

test("readers see only the old state while MongoDB holds back a commit", { skip }, () =>
  withDatabase(async () => {
    const play = fastPlayer(CAUGHT);
    for (let ball = 0; ball < 9; ball++) await play();
    const { match } = await getOk("/demo");
    const readState = async () => {
      const state = [];
      for (const path of ["score", "deliveries", "commentary"]) {
        state.push(await getOk(`/${match._id}/${path}`));
      }
      return state;
    };
    const old = await readState();
    assert.equal(old[0].lastSequence, 9);

    await holdCommits(3000);
    commands = [];
    let isSaved = false;
    const turn = play().then((result) => {
      isSaved = true;
      return result;
    });
    const isHeld = () => commands.some(({ name }) => name === "commitTransaction");
    for (const end = Date.now() + 2000; !isHeld(); ) {
      assert.ok(Date.now() < end, "The commit was not sent in time");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Everything of the 10th ball was sent, which also ends the innings.
    assert.deepEqual(await readState(), old);
    assert.equal(isSaved, false); // or this would prove nothing
    assert.equal((await turn).isInningsOver, true);
    await holdCommits(0);

    const [score, deliveries, commentary] = await readState();
    assert.deepEqual([score.lastSequence, score.current.inningsNumber], [10, 2]);
    assert.deepEqual(numbersOf(deliveries.deliveries), upTo(10));
    const types = commentary.commentary.slice(-2).map(({ eventType }) => eventType);
    assert.deepEqual(types, ["wicket", "inningsBreak"]);
  }));

test("readers that follow a fast match see every ball once", { skip }, (t) =>
  withDatabase(async (db) => {
    const play = fastPlayer(seeded(11));
    let turn = await play();
    const id = turn.match;
    let requests = 0;
    const follow = async (path) => {
      const seen = [];
      const counts = new Set();
      for (let after = 0; ; ) {
        const isOver = turn.isMatchOver;
        const page = await getOk(`/${id}/${path}?after=${after}&limit=100`);
        requests++;
        assert.ok(page.lastSequence >= after);
        counts.add(page.lastSequence);
        seen.push(...page[path]);
        after = page.nextAfter;
        if (isOver && after === page.lastSequence) return { path, seen, counts: counts.size };
      }
    };
    const watch = async () => {
      let last = 0;
      const counts = new Set();
      for (let isOver = false; !isOver; ) {
        isOver = turn.isMatchOver;
        const { lastSequence, innings, current: now } = await getOk(`/${id}/score`);
        requests++;
        assert.ok(lastSequence >= last);
        assert.equal(now.inningsNumber, innings.at(-1).inningsNumber);
        last = lastSequence;
        counts.add(last);
      }
      return { path: "score", counts: counts.size };
    };
    const playing = (async () => {
      while (!turn.isMatchOver) turn = await play();
    })();
    const paths = ["deliveries", "commentary", "deliveries", "commentary"];
    const readers = await Promise.all([...paths.map(follow), watch(), playing]);

    const _id = new mongoose.Types.ObjectId(id);
    const stored = {
      deliveries: await read(db, "deliveries", { match: _id }),
      commentary: (await read(db, "commentaries", { match: _id })).slice(1), // without the toss
    };
    for (const { path, seen, counts } of readers.filter(Boolean)) {
      if (seen) assert.deepEqual(numbersOf(seen), numbersOf(stored[path]));
      assert.ok(counts > 20, `${path} saw only ${counts} states`); // they really overlapped
    }
    t.diagnostic(`${turn.sequence} balls, ${requests} requests, no error`);
  }));
