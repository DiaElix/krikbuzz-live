// Checks the API contract with a real MongoDB on this computer: the real routes, simulator
// turns and WebSocket. Skipped unless TEST_MONGODB_URI is set, and it refuses any address
// that is not local. MongoDB must be a replica set, see simulator.db.test.js.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const { WebSocket } = require("ws");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");
const Match = require("../models/Match");
const Delivery = require("../models/Delivery");
const { createLive, isLiveRequest } = require("../realtime/live");
const { prepareSimulator } = require("../scripts/prepareSimulator");
const { playTurn } = require("../simulator/playTurn");

const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const name = `contracttest_${newId()}`;
const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));

const app = express();
let live;
let server;
let base;
let now = Date.now();

// Plays at once: the time that playTurn sees moves on by itself.
const play = async (count = 1) => {
  for (let i = 0; i < count; i++) {
    now += 60000;
    assert.ok(await playTurn({ clock: () => now }));
    live.wake();
  }
};
const request = async (path, { method = "GET", body, token } = {}) => {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body && { "Content-Type": "application/json" }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body && JSON.stringify(body),
  });
  return [response.status, await response.json()];
};
const connect = (query) => {
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws?${query}`);
  const viewer = { socket, seqs: [], messages: [] };
  socket.on("message", (data) => {
    const message = JSON.parse(data);
    viewer.messages.push(message);
    if (message.type === "ball") viewer.seqs.push(message.seq);
  });
  viewer.closed = once(socket, "close").then(([code]) => code);
  socket.on("error", () => {});
  return viewer;
};
const until = async (condition) => {
  for (let i = 0; i < 500; i++) {
    if (await condition()) return;
    await wait(20);
  }
  assert.fail("This did not happen within 10 s");
};
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const lastSeq = async () =>
  (await request("/api/matches/demo/balls?since=0"))[1].balls.at(-1)?.seq ?? 0;

test.before(async () => {
  if (skip) return;
  await mongoose.connection.openUri(uri, { dbName: name, directConnection: true });
  await Promise.all(Object.values(mongoose.models).map((Model) => Model.init()));
  assert.ok(await prepareSimulator({ confirm: async () => true, log: () => {} }));
  app.use(express.json());
  app.use("/api/auth", require("../routes/authRoutes"));
  app.use("/api/matches", require("../routes/matchRoutes"));
  app.use(errorHandler);
  live = createLive();
  server = http.createServer({ shouldUpgradeCallback: isLiveRequest }, app);
  server.on("upgrade", live.handleUpgrade);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (skip) return;
  await live?.close();
  server?.close();
  server?.closeAllConnections();
  if (mongoose.connection.name === name) await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

test("before the first ball, a viewer waits and then gets everything", { skip }, async () => {
  assert.equal((await request("/api/matches/demo/balls?since=0"))[0], 404);
  const viewer = connect("matchId=demo&since=0");
  await once(viewer.socket, "open");
  await play(3);
  await until(() => viewer.seqs.length === 3);
  assert.deepEqual(viewer.seqs, [1, 2, 3]);
  viewer.socket.close();
});

test("signup and login give a token and the role; nobody signs up as admin", { skip }, async () => {
  const details = { email: "asha@example.com", password: "correct-horse", name: "Asha" };
  const [status, body] = await request("/api/auth/signup", {
    method: "POST",
    body: { ...details, role: "admin", isAdmin: true },
  });
  assert.equal(status, 201);
  assert.deepEqual([typeof body.token, body.user.role], ["string", "fan"]);
  const login = { email: details.email, password: details.password };
  const [, again] = await request("/api/auth/login", { method: "POST", body: login });
  assert.deepEqual([typeof again.token, again.user], ["string", body.user]);

  const simulate = (token, id = "demo") =>
    request(`/api/matches/${id}/simulate`, { method: "POST", token });
  assert.equal((await simulate())[0], 401);
  assert.equal((await simulate(body.token))[0], 403);
  await User.updateOne({ email: details.email }, { role: "admin" });
  const [, admin] = await request("/api/auth/me", { token: body.token });
  assert.equal(admin.user.role, "admin");
  assert.equal((await simulate(body.token))[0], 409); // no simulator runs in this test
  let ensured = 0;
  app.locals.simulator = { ensure: () => ensured++ };
  const [ok, answer] = await simulate(body.token);
  assert.deepEqual([ok, answer.status, ensured], [200, "running", 1]);
  assert.equal((await simulate(body.token, answer.matchId))[0], 200);
  assert.equal((await simulate(body.token, newId()))[0], 404);
  assert.equal((await simulate(body.token, "nonsense"))[0], 400);
});

test("demo works on every match route, and a wrong since is refused", { skip }, async () => {
  for (const path of ["", "/score", "/deliveries", "/commentary", "/balls"]) {
    assert.equal((await request(`/api/matches/demo${path}`))[0], 200, path);
  }
  for (const since of ["-1", "1.5", "abc", "", "1&since=2"]) {
    assert.equal((await request(`/api/matches/demo/balls?since=${since}`))[0], 400, since);
  }
  assert.equal((await request(`/api/matches/${newId()}/balls`))[0], 404);
  assert.equal((await request("/api/matches/nonsense/balls"))[0], 400);
});

test("a wrong WebSocket address gets one error and is closed", { skip }, async () => {
  for (const [query, code] of Object.entries({
    "matchId=nonsense&since=0": "invalid_match_id",
    [`matchId=${newId()}&since=0`]: "match_not_found",
    "matchId=demo&since=-1": "invalid_since",
  })) {
    const viewer = connect(query);
    assert.equal(await viewer.closed, 1008);
    assert.deepEqual(viewer.messages, [{ type: "error", code }]);
  }
});

test("viewers who come and go miss nothing through three matches", { skip }, async () => {
  const start = await lastSeq();
  let isPlaying = true;
  // Each viewer leaves at random moments, and comes back with the last seq it has.
  const roam = async () => {
    const seqs = [];
    while (isPlaying) {
      const viewer = connect(`matchId=demo&since=${seqs.at(-1) ?? start}`);
      await wait(20 + Math.random() * 400);
      viewer.socket.terminate();
      seqs.push(...viewer.seqs);
      await viewer.closed;
    }
    const end = await lastSeq();
    const viewer = connect(`matchId=demo&since=${seqs.at(-1) ?? start}`);
    await once(viewer.socket, "open");
    await until(() => (viewer.seqs.at(-1) ?? seqs.at(-1)) === end);
    viewer.socket.close();
    return [...seqs, ...viewer.seqs];
  };
  const steady = connect(`matchId=demo&since=${start}`);
  const roaming = Array.from({ length: 12 }, roam);
  while ((await Match.countDocuments({ isDemo: true })) < 3) await play(10);
  await play(10);
  isPlaying = false;

  const all = await Promise.all(roaming);
  const end = await lastSeq();
  await until(() => steady.seqs.at(-1) === end);
  for (const seqs of [steady.seqs, ...all]) assert.deepEqual(seqs, range(start + 1, end));
  steady.socket.close();

  // REST gives the same balls, in one answer, for any since.
  for (const since of [0, start, 250, end - 1, end, end + 5]) {
    const [, { balls }] = await request(`/api/matches/demo/balls?since=${since}`);
    assert.deepEqual(balls.map(({ seq }) => seq), range(since + 1, Math.max(end, since)));
  }
  const [, { balls }] = await request("/api/matches/demo/balls?since=0");
  assert.deepEqual({ type: "ball", ...balls[start] }, steady.messages[0]);
  assert.ok(balls.every(({ batter, bowler, innings }) => batter && bowler && innings));
  assert.equal(new Set(balls.map(({ matchId }) => matchId)).size, 3);
});

test("a match's own ID gives only its balls, with the same seq", { skip }, async () => {
  const matches = await Match.find({ isDemo: true }).sort({ seqOffset: 1 }).lean();
  const [, middle, current] = matches;
  const numbers = ({ seqOffset, deliveryCount }) => range(seqOffset + 1, seqOffset + deliveryCount);
  const [, { balls }] = await request(`/api/matches/${middle._id}/balls`);
  assert.deepEqual(balls.map(({ seq }) => seq), numbers(middle));

  const old = connect(`matchId=${middle._id}&since=0`);
  const now = connect(`matchId=${current._id}`);
  await until(() => now.seqs.length === current.deliveryCount);
  await play(2);
  await until(() => now.seqs.length === current.deliveryCount + 2);
  assert.deepEqual(old.seqs, numbers(middle));
  for (const { socket } of [old, now]) socket.close();
});

test("without a signal, as on another server, a ball arrives within 1 s", { skip }, async () => {
  const viewer = connect(`matchId=demo&since=${await lastSeq()}`);
  await once(viewer.socket, "open");
  await wait(300);
  now += 60000;
  await playTurn({ clock: () => now }); // nobody calls wake()
  const saved = Date.now();
  await until(() => viewer.seqs.length === 1);
  assert.ok(Date.now() - saved < 1000);
  viewer.socket.close();
});

test("a missing ball gives an error and never a silent gap", { skip }, async () => {
  const [match] = await Match.find({ isDemo: true }).sort({ seqOffset: 1 }).limit(1).lean();
  const ball = await Delivery.findOneAndDelete({ match: match._id, sequence: 5 }).lean();
  assert.equal((await request("/api/matches/demo/balls?since=0"))[0], 500);
  const viewer = connect("matchId=demo&since=0");
  assert.equal(await viewer.closed, 1013);
  assert.deepEqual(viewer.seqs, []);
  await Delivery.collection.insertOne(ball);
  assert.equal((await request("/api/matches/demo/balls?since=0"))[0], 200);
});
