// The prediction game with a real MongoDB on this computer. Skipped unless TEST_MONGODB_URI is
// set, and it refuses any address that is not local. It must be a replica set, see
// simulator.db.test.js.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Prediction = require("../models/Prediction");
const { createToken } = require("../utils/token");
const { prepareSimulator } = require("../scripts/prepareSimulator");
const { playTurn } = require("../simulator/playTurn");
const { nextOverOf, pointsFor, settle, findNextOver, createSettler } = require("../services/predictions");

const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const name = `predictiontest_${newId()}`;
let server;
let base;
let now = Date.now();
let match;

const play = (random = Math.random) => {
  now += 60000;
  return playTurn({ clock: () => now, random });
};
// With this, randomBall always gives one run and no wicket.
const SINGLE = () => 0.5;
const CAUGHT = () => 0.963;
const newFan = async (fanName) => {
  const _id = newId();
  // Not through the model, because hashing a password for each fan would be slow.
  await User.collection.insertOne({ _id, name: fanName, email: `${_id}@example.com`, role: "user" });
  return { _id, name: fanName, token: createToken(_id) };
};
const request = async (path, { fan, body } = {}) => {
  const response = await fetch(`${base}/api/matches/${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      ...(body && { "Content-Type": "application/json" }),
      ...(fan && { Authorization: `Bearer ${fan.token}` }),
    },
    body: body && JSON.stringify(body),
  });
  return [response.status, await response.json()];
};
const predict = (fan, body, id = "demo") => request(`${id}/predictions`, { fan, body });
const board = async (id = "demo") => (await request(`${id}/leaderboard`))[1].leaderboard;
const newest = () => Innings.findOne({ match }).sort({ inningsNumber: -1 }).lean();
const playUntil = async (condition, random) => {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await play(random);
  }
  assert.fail("This never happened");
};
const hasStarted = ({ innings, over }) => async () => {
  const next = await findNextOver(match);
  return !next || next.innings > innings || next.over > over;
};

test.before(async () => {
  if (skip) return;
  await mongoose.connection.openUri(uri, { dbName: name, directConnection: true });
  await Promise.all([User, Match].map((Model) => Model.init()));
  assert.ok(await prepareSimulator({ confirm: async () => true, log: () => {} }));
  const app = express();
  app.use(express.json());
  app.use("/api/matches", require("../routes/matchRoutes"));
  app.use(errorHandler);
  server = http.createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
  await play(SINGLE);
  match = (await Match.findOne({ isDemo: true }))._id;
});
test.after(async () => {
  if (skip) return;
  server?.close();
  server?.closeAllConnections();
  if (mongoose.connection.name === name) await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

test("the next over and the points", () => {
  const next = (balls, bowler, inningsNumber = 1, status = "in_progress") =>
    nextOverOf({ inningsNumber, balls, bowler, status });
  assert.deepEqual(next(0, null), { innings: 1, over: 0 });
  assert.deepEqual(next(0, "b"), { innings: 1, over: 1 }); // only a wide so far
  assert.deepEqual(next(6, null), { innings: 1, over: 1 });
  assert.deepEqual(next(113, "b"), { innings: 1, over: 19 });
  assert.deepEqual(next(114, "b"), { innings: 2, over: 0 });
  assert.equal(next(114, "b", 2), null);
  assert.equal(next(30, null, 2, "completed"), null);
  assert.equal(nextOverOf(null), null);

  const points = (runs) => ["0-5", "6-10", "11+"].map((bucket) => pointsFor(bucket, runs));
  for (const runs of [0, 5]) assert.deepEqual(points(runs), [10, 3, 0]);
  for (const runs of [6, 10]) assert.deepEqual(points(runs), [3, 10, 3]);
  for (const runs of [11, 36]) assert.deepEqual(points(runs), [0, 3, 10]);
});

test("only the next over can be predicted, once, by a fan who is logged in", { skip }, async () => {
  const fan = await newFan("Asha");
  const good = { innings: 1, over: 1, bucket: "6-10" };
  assert.equal((await predict(undefined, good))[0], 401);
  for (const bad of [
    { ...good, bucket: "6 - 10" },
    { ...good, bucket: ["6-10"] },
    { ...good, over: "1" },
    { ...good, over: -1 },
    { ...good, innings: 0 },
    {},
  ]) {
    assert.equal((await predict(fan, bad))[0], 400, JSON.stringify(bad));
  }
  assert.deepEqual(
    [(await predict(fan, { ...good, over: 0 }))[0], (await predict(fan, { ...good, over: 2 }))[0]],
    [409, 409]
  );
  assert.equal((await predict(fan, { ...good, innings: 2, over: 0 }))[0], 409);
  assert.equal((await predict(fan, good, String(newId())))[0], 404);

  // Ten requests at once save one prediction.
  const all = await Promise.all(Array.from({ length: 10 }, () => predict(fan, good)));
  assert.deepEqual(all.map(([status]) => status).sort(), [201, ...Array(9).fill(409)]);
  const [, { prediction }] = all.find(([status]) => status === 201);
  assert.deepEqual([prediction.over, prediction.bucket, prediction.status], [1, "6-10", "open"]);
  assert.equal(await Prediction.countDocuments({ user: fan._id }), 1);
  // MongoDB itself refuses a second one.
  const { _id, ...copy } = await Prediction.findOne({ user: fan._id }).lean();
  await assert.rejects(Prediction.collection.insertOne(copy), { code: 11000 });
});

test("an over is scored exactly once, however often it is tried", { skip }, async () => {
  const fans = await Promise.all(["Low", "Mid", "High"].map(newFan));
  const buckets = ["0-5", "6-10", "11+"];
  for (const [index, fan] of fans.entries()) {
    assert.equal((await predict(fan, { innings: 1, over: 1, bucket: buckets[index] }))[0], 201);
  }
  // Nothing is scored while the over goes on.
  await playUntil(async () => (await newest()).balls === 11, SINGLE);
  assert.deepEqual([await settle(), await board()], [[], []]);
  await play(SINGLE); // six singles: 6 runs
  const changed = await Promise.all(Array.from({ length: 8 }, settle));
  assert.equal(changed.flat().filter((id) => id === String(match)).length >= 1, true);
  await settle();

  const rows = await board();
  const points = Object.fromEntries(rows.map((row) => [row.name, row.points]));
  assert.deepEqual(points, { Asha: 10, Mid: 10, Low: 3, High: 3 });
  assert.deepEqual(rows.map(({ rank }) => rank), [1, 1, 3, 3]);
  assert.deepEqual(rows.map((row) => row.correctPredictions), [1, 1, 0, 0]);
  assert.ok(rows.every((row) => !("email" in row)));
  assert.deepEqual(await board(String(match)), rows);

  const [, { predictions }] = await request("demo/predictions", { fan: fans[0] });
  assert.deepEqual(
    predictions.map(({ status, points: own, overRuns }) => [status, own, overRuns]),
    [["scored", 3, 6]]
  );
});

test("the runs of an over include its extras, and agree with the deliveries", { skip }, async () => {
  const fan = await newFan("Extra");
  for (let i = 0; i < 4; i++) {
    const next = await findNextOver(match);
    assert.equal((await predict(fan, { ...next, bucket: "0-5" }))[0], 201);
    await playUntil(hasStarted(next));
    await playUntil(hasStarted({ ...next, over: next.over + 1 }));
    await settle();
    const saved = await Prediction.findOne({ user: fan._id, over: next.over }).lean();
    const innings = await Innings.findOne({ match, inningsNumber: next.innings }).lean();
    const balls = await Delivery.find({ innings: innings._id, overNumber: next.over }).lean();
    const runs = balls.reduce((sum, ball) => sum + ball.runs + ball.extras, 0);
    assert.deepEqual([saved.overRuns, saved.points], [runs, pointsFor("0-5", runs)]);
  }
});

test("no prediction is accepted after the over has started, even at that moment", { skip }, async () => {
  const fans = await Promise.all(Array.from({ length: 60 }, (_, i) => newFan(`Racer ${i}`)));
  let left = fans;
  const counts = { 201: 0, 409: 0 };
  for (let round = 0; round < 5; round++) {
    // Go on to the last ball before a new over.
    await playUntil(async () => (await newest()).bowler === null, SINGLE);
    const next = await findNextOver(match);
    const racing = left.slice(0, 12);
    left = left.slice(12);
    // The first ball of the over is saved while the predictions arrive.
    const turn = play(SINGLE);
    const answers = await Promise.all(
      racing.map(async (fan, index) => {
        await new Promise((resolve) => setTimeout(resolve, index * 3));
        return [fan, (await predict(fan, { ...next, bucket: "6-10" }))[0]];
      })
    );
    await turn;
    const innings = await Innings.findOne({ match, inningsNumber: next.innings }).lean();
    const first = await Delivery.findOne({ innings: innings._id, overNumber: next.over })
      .sort({ sequence: 1 })
      .lean();
    for (const [fan, status] of answers) {
      counts[status]++;
      const saved = await Prediction.findOne({ user: fan._id }).lean();
      assert.equal(saved?.status, status === 201 ? "open" : undefined);
    }
    assert.ok(first);
    // From now on it is locked for everybody.
    const late = await newFan("Late");
    const [status, { message }] = await predict(late, { ...next, bucket: "6-10" });
    assert.equal(status, 409);
    assert.match(message, /locked/);
  }
  assert.equal(counts[201] + counts[409], 60);
});

test("an over that is never bowled gives no points", { skip }, async () => {
  const fan = await newFan("Void");
  // Goes on to the first ball after which only one wicket is left.
  await playUntil(async () => (await newest()).wickets === 9, CAUGHT);
  if ((await newest()).bowler === null) await play(SINGLE); // it fell at the end of an over
  const next = await findNextOver(match);
  const { inningsNumber, bowler } = await newest();
  assert.ok(bowler, "the last wicket falls in the over before");
  assert.equal((await predict(fan, { ...next, bucket: "0-5" }))[0], 201);
  await playUntil(async () => (await newest()).inningsNumber !== inningsNumber, CAUGHT);
  await settle();
  const saved = await Prediction.findOne({ user: fan._id }).lean();
  assert.deepEqual([saved.status, saved.points], ["void", null]);
  assert.ok(!(await board()).some((row) => row.name === "Void"));
});

test("a pending prediction is never scored, and can be taken over later", { skip }, async () => {
  const fan = await newFan("Broken off");
  const next = await findNextOver(match);
  const key = { user: fan._id, match, ...next };
  await Prediction.create({ ...key, isDemo: true, bucket: "11+" });
  assert.equal((await predict(fan, { ...next, bucket: "0-5" }))[0], 409); // perhaps still running
  await Prediction.collection.updateOne(key, { $set: { createdAt: new Date(Date.now() - 20000) } });
  assert.equal((await predict(fan, { ...next, bucket: "0-5" }))[0], 201);
  const saved = await Prediction.findOne({ user: fan._id }).lean();
  assert.deepEqual([saved.status, saved.bucket], ["open", "0-5"]);
});

test("a scored over sends the leaderboard of the demo and of the match", { skip }, async () => {
  const sent = [];
  const settler = createSettler({ publish: (id, message) => sent.push([id, message]) });
  const { innings, over } = await Prediction.findOne({ status: "open" }).lean();
  await playUntil(hasStarted({ innings, over: over + 1 }), SINGLE);
  settler.wake();
  for (let i = 0; i < 100 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(sent.map(([id]) => id), ["demo", String(match)]);
  for (const [id, message] of sent) {
    assert.deepEqual([message.type, message.matchId], ["leaderboard", id]);
    assert.deepEqual(message.leaderboard, await board(id));
  }
});

test("a finished match has no next over, and the demo leaderboard goes on", { skip }, async () => {
  const before = await board();
  await playUntil(async () => (await Match.findById(match)).status === "completed", CAUGHT);
  const fan = await newFan("Too late");
  const [status, { message }] = await predict(fan, { innings: 2, over: 5, bucket: "0-5" });
  assert.deepEqual([status, message], [409, "There is no over to predict now"]);
  await play(SINGLE); // the next match
  const [, demo] = await request("demo");
  assert.notEqual(demo.match._id, String(match));
  assert.deepEqual(await board(), before);
  assert.deepEqual(await board(demo.match._id), []);
});

test("a ball between saving and accepting a prediction refuses it", { skip }, async (t) => {
  match = (await Match.findOne({ isDemo: true, status: "live" }))._id;
  await playUntil(async () => (await newest()).bowler === null, SINGLE);
  const next = await findNextOver(match);
  const create = Prediction.create.bind(Prediction);
  t.mock.method(Prediction, "create", async (...args) => {
    const saved = await create(...args);
    await play(SINGLE); // the first ball of the over that was just predicted
    return saved;
  });
  const fan = await newFan("Unlucky");
  const [status, { message }] = await predict(fan, { ...next, bucket: "6-10" });
  assert.equal(status, 409);
  assert.match(message, /locked/);
  assert.equal(await Prediction.countDocuments({ user: fan._id }), 0);
});
