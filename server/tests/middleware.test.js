const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const { MongoServerError } = require("mongoose").mongo;
const AppError = require("../utils/AppError");
const notFound = require("../middleware/notFound");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");
const Match = require("../models/Match");
const Player = require("../models/Player");

const SECRET = "mongodb://admin:hunter2@internal-host";

// A small app with one route per kind of error. Express 5 passes errors thrown
// in async routes to errorHandler automatically.
const app = express();
app.use(express.json({ limit: "1kb" }));
app.post("/echo", (req, res) => res.json(req.body));
app.get("/matches/:id", async (req, res) => {
  res.json(await Match.findById(req.params.id));
});
app.get("/by-innings/:n", async (req, res) => {
  res.json(await Match.find({ currentInnings: req.params.n }));
});
app.post("/users", async (req, res) => res.json(await User.create(req.body)));
app.post("/players", async (req, res) => {
  await new Player(req.body).validate();
  res.json({});
});
app.get("/app-error", () => {
  throw new AppError(403, "Not allowed");
});
app.get("/crash", async () => {
  throw new Error(`Cannot connect to ${SECRET}`);
});
app.get("/hidden/:status", (req) => {
  throw Object.assign(new Error(SECRET), { status: Number(req.params.status) });
});
app.get("/text", () => {
  throw SECRET;
});
app.get("/half-sent", (req, res) => {
  res.write("partial");
  throw new Error(SECRET);
});
app.use(notFound);
app.use(errorHandler);

let server;
let logged;
const realConsoleError = console.error;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.beforeEach(() => {
  logged = [];
  console.error = (...args) => logged.push(args);
});
test.afterEach(() => {
  console.error = realConsoleError;
});
test.after(() => server.close());

const send = (path, options) =>
  fetch(`http://127.0.0.1:${server.address().port}${path}`, options);

const post = (path, body) =>
  send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

// Checks the whole response, so any extra detail that leaks out fails the test.
const expectError = async (request, status, body) => {
  const response = await request;
  assert.deepEqual([response.status, await response.json()], [status, body]);
};

const SERVER_ERROR = { message: "Something went wrong. Please try again later." };

test("unknown routes return 404 without the query string", async () => {
  await expectError(send("/missing?token=private"), 404, {
    message: "Route not found: GET /missing",
  });
  await expectError(post("/missing", {}), 404, {
    message: "Route not found: POST /missing",
  });
});

test("invalid ObjectIds return 400", () =>
  expectError(send("/matches/not-an-id"), 400, {
    message: "Invalid ID",
    errors: { _id: "Invalid ID" },
  }));

test("other values of the wrong type return 400", () =>
  expectError(send("/by-innings/two"), 400, {
    message: "Invalid value",
    errors: { currentInnings: "Invalid value" },
  }));

test("validation errors return 400 with a message for each field", async () => {
  await expectError(post("/users", { email: "nope", password: "short" }), 400, {
    message: "Validation failed",
    errors: {
      name: "name is required",
      email: "Please enter a valid email",
      password: "Password must be at least 8 characters",
    },
  });
  await expectError(
    post("/players", { name: "P", role: "Bowler", team: "not-an-id" }),
    400,
    { message: "Validation failed", errors: { team: "Invalid value" } }
  );
});

test("a password of the wrong type is not repeated in the response", () =>
  expectError(
    post("/users", { name: "A", email: "a@b.co", password: { x: "my-secret" } }),
    400,
    { message: "Validation failed", errors: { password: "Invalid value" } }
  ));

test("duplicate keys return 409 with field names but no values", async () => {
  // The same error MongoDB sends when an email is already registered.
  User.collection.insertOne = async () => {
    throw new MongoServerError({
      message: `E11000 duplicate key error collection: krikbuzz.users index: email_1 dup key: { email: "a@b.co" }`,
      code: 11000,
      keyPattern: { email: 1 },
      keyValue: { email: "a@b.co" },
    });
  };
  await expectError(
    post("/users", { name: "A", email: "a@b.co", password: "long-enough" }),
    409,
    { message: "Record already exists", errors: { email: "Already in use" } }
  );
});

test("unreadable or oversized request bodies return a clear error", async () => {
  await expectError(post("/echo", '{"password": oops}'), 400, {
    message: "Request body is not valid JSON",
  });
  await expectError(post("/echo", { text: "x".repeat(2000) }), 413, {
    message: "request entity too large",
  });
});

test("AppError sends its status and message", () =>
  expectError(send("/app-error"), 403, { message: "Not allowed" }));

test("unexpected errors are logged but hidden from the user", async () => {
  await expectError(send("/crash"), 500, SERVER_ERROR);
  assert.equal(logged.length, 1);
  assert.match(logged[0][0].stack, /hunter2/); // full detail stays on the server

  await expectError(send("/text"), 500, SERVER_ERROR);
  await expectError(send("/hidden/503"), 500, SERVER_ERROR);
  await expectError(send("/hidden/200"), 500, SERVER_ERROR);
  await expectError(send("/hidden/404"), 404, { message: "Not Found" });
});

test("expected errors are not logged as server failures", async () => {
  await (await send("/matches/not-an-id")).json();
  await (await send("/missing")).json();
  assert.equal(logged.length, 0);
});

test("an error after the response has started closes the connection", async () => {
  const response = await send("/half-sent");
  await assert.rejects(response.text());
});

test("successful requests are not affected", async () => {
  Match.collection.findOne = async () => null;
  const found = await send(`/matches/${newId()}`);
  assert.deepEqual([found.status, await found.json()], [200, null]);
  const echo = await post("/echo", { ok: true });
  assert.deepEqual(await echo.json(), { ok: true });
});
