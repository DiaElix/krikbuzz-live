require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const net = require("node:net");
const { once } = require("node:events");
const mongoose = require("mongoose");
const User = require("../models/User");
const Team = require("../models/Team");

const PORT = "5987"; // not 5000, so a running dev server does not clash

// server.js names only a port, so it would listen on every address of this computer. The
// tests must not be reachable from outside. Tests that replace "listen" are not affected.
const LOCAL = "127.0.0.1";
const started = []; // every server that was told to listen
const { listen } = net.Server.prototype;
net.Server.prototype.listen = function (...values) {
  assert.equal(values.length, 1); // only the port, as server.js does it
  started.push(this);
  return listen.call(this, values[0], LOCAL);
};

// Tries until the server is listening, for up to 5 seconds.
const fetchWhenReady = async (url) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(url);
    } catch (error) {
      if (attempt === 50) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
};

test("db name is opt-in; server starts and answers", async () => {
  const options = [];
  mongoose.connect = async (uri, option) => {
    options.push(option);
  };

  const connectDB = require("../config/db");
  delete process.env.MONGODB_DB_NAME;
  await connectDB();
  process.env.MONGODB_DB_NAME = "krikbuzz";
  await connectDB();
  assert.deepEqual(options, [{}, { dbName: "krikbuzz" }]);

  for (const Model of [User, Team]) Model.init = async () => {};
  process.env.PORT = PORT;
  require("../server");
  const response = await fetchWhenReady(`http://127.0.0.1:${PORT}/`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "Backend is running");
  assert.deepEqual(started.map((server) => server.address().address), [LOCAL]);

  // Unknown addresses reach notFound and errorHandler in the real app.
  const missing = await fetch(`http://127.0.0.1:${PORT}/nope`);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { message: "Route not found: GET /nope" });

  // The auth routes are connected in the real app.
  const me = await fetch(`http://127.0.0.1:${PORT}/api/auth/me`);
  assert.equal(me.status, 401);
  assert.deepEqual(await me.json(), { message: "Please log in" });

  // So are the team and match routes. A bad ID is refused without a database.
  for (const name of ["teams", "matches"]) {
    const bad = await fetch(`http://127.0.0.1:${PORT}/api/${name}/bad-id`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).message, "Invalid ID");
    const create = await fetch(`http://127.0.0.1:${PORT}/api/${name}`, { method: "POST" });
    assert.equal(create.status, 401);
  }

  assert.deepEqual(mongoose.modelNames().sort(), [
    "AiUsage",
    "ChatMessage",
    "Commentary",
    "Delivery",
    "Innings",
    "InningsSummary",
    "LineBatch",
    "Match",
    "Player",
    "Prediction",
    "Simulation",
    "Team",
    "User",
  ]);
});

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

// Starts server.js again with a pretend database that is ready at once.
const startAgain = () => {
  mongoose.connect = async () => {};
  for (const Model of [User, Team]) Model.init = async () => {};
  delete require.cache[require.resolve("../server")];
  require("../server");
};

// Collects what is logged instead of showing it. dotenv also writes a notice to
// console.error, so only the server's own errors are kept.
const captureLogs = (t) => {
  const logs = { log: [], error: [] };
  for (const [name, lines] of Object.entries(logs)) {
    t.mock.method(console, name, (...args) => {
      const line = args.join(" ");
      if (name === "log" || line.startsWith("Server")) lines.push(line);
    });
  }
  return logs;
};
const RUNNING = /server running/;

test("a port that is already in use stops the server with a clear error", async (t) => {
  const other = net.createServer().listen(0); // 0 = any free port
  await once(other, "listening");
  assert.equal(other.address().address, LOCAL);
  t.after(() => other.close());

  process.env.PORT = String(other.address().port);
  const logs = captureLogs(t);
  const exitCode = new Promise((resolve, reject) => {
    t.mock.method(process, "exit", resolve);
    setTimeout(() => reject(new Error("The server did not stop")), 2000).unref();
  });
  startAgain();

  assert.equal(await exitCode, 1);
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /^Server startup failed: .*EADDRINUSE/);
  assert.doesNotMatch(logs.log.join("\n"), RUNNING);
});

test("the server reports that it is running only once it is listening", async (t) => {
  // Notes the server instead of opening a port, so the test decides what happens.
  let server;
  t.mock.method(net.Server.prototype, "listen", function () {
    server = this;
    return this;
  });
  const exit = t.mock.method(process, "exit", () => {});
  const logs = captureLogs(t);
  startAgain();
  await nextTurn();
  assert.ok(server);
  assert.doesNotMatch(logs.log.join("\n"), RUNNING);

  server.emit("listening");
  await nextTurn();
  assert.match(logs.log.at(-1), RUNNING);

  // A later problem is logged safely, and does not stop the server.
  server.emit("error", new Error("Lost mongodb://admin:hunter22@db.invalid"));
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /^Server error: /);
  assert.doesNotMatch(logs.error[0], /hunter22/);
  assert.equal(exit.mock.callCount(), 0);
});

// Holds back one index at a time while the other is ready at once. No timers are
// needed: with these stand-ins, startup never waits for anything outside this
// process, so by the next setImmediate it has gone as far as it can.
for (const [slow, ready] of [[User, Team], [Team, User]]) {
  test(`the server does not listen until the ${slow.modelName} index is ready`, async (t) => {
    mongoose.connect = async () => {};

    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    slow.init = () => held;
    ready.init = async () => {};

    // Notes the call instead of opening a port.
    const listen = t.mock.method(net.Server.prototype, "listen", () => {});
    delete require.cache[require.resolve("../server")]; // so that it starts again
    require("../server");

    await nextTurn();
    assert.equal(listen.mock.callCount(), 0);
    release();
    await nextTurn();
    assert.equal(listen.mock.callCount(), 1);
  });
}
