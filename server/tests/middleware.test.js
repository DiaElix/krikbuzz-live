const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const { inspect } = require("node:util");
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
// These two throw whatever the current test chooses.
let makeError;
app.post("/throw", (req) => {
  throw makeError(req.body);
});
app.post("/throw-late", (req, res) => {
  res.write("partial");
  throw makeError(req.body);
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

// The connection may close before or after the client sees the first part.
const expectCutOff = (request) =>
  assert.rejects(async () => (await request).text(), TypeError);

// The only things a log entry may contain: error type, code and file locations.
const SAFE_LOG =
  /^Unexpected error: [A-Za-z]+( \(code \w+\))?(\n {4}at [\w@.\\/-]+\.js:\d+)+$/;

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
    message: "Payload Too Large",
  });
});

test("AppError sends its status and message", () =>
  expectError(send("/app-error"), 403, { message: "Not allowed" }));

test("unexpected errors are logged without secrets and hidden from the user", async () => {
  await expectError(send("/crash"), 500, SERVER_ERROR);
  assert.equal(logged.length, 1);
  assert.match(logged[0][0], SAFE_LOG);

  await expectError(send("/text"), 500, SERVER_ERROR);
  await expectError(send("/hidden/503"), 500, SERVER_ERROR);
  await expectError(send("/hidden/200"), 500, SERVER_ERROR);
  await expectError(send("/hidden/404"), 404, { message: "Not Found" });
  assert.doesNotMatch(logged.flat().join(), /hunter2|internal-host/);
});

test("expected errors are not logged as server failures", async () => {
  await (await send("/matches/not-an-id")).json();
  await (await send("/missing")).json();
  assert.equal(logged.length, 0);
});

test("an error after the response has started closes the connection", async () => {
  await expectCutOff(send("/half-sent"));
});

test("successful requests are not affected", async () => {
  Match.collection.findOne = async () => null;
  const found = await send(`/matches/${newId()}`);
  assert.deepEqual([found.status, await found.json()], [200, null]);
  const echo = await post("/echo", { ok: true });
  assert.deepEqual(await echo.json(), { ok: true });
});

// Express writes its own log slightly after the response, so wait for it.
const waitForLogs = () => new Promise((resolve) => setTimeout(resolve, 50));

// [description, submitted body, text that must not be logged]
const SUBMITTED = [
  ["ordinary password", { password: "longpassword1" }, "longpassword1"],
  ["short password", { password: "Abc123!" }, "Abc123!"],
  ["quotes", { password: 'my"secret"pw' }, "secret"],
  ["line breaks", { password: "topsecret\nsecond" }, /topsecret|second/],
  ["fake stack line", { password: "x\n    at hidden (C:\\hidden.js:1:1)\n" }, "hidden"],
  ["number", { password: 1234567890 }, "1234567890"],
  ["object", { password: { x: "hiddenvalue" } }, "hiddenvalue"],
  ["array", { password: ["hiddenvalue"] }, "hiddenvalue"],
  ["newPassword", { newPassword: "longpassword2" }, "longpassword2"],
  ["currentPassword", { currentPassword: "longpassword3" }, "longpassword3"],
  ["nested field", { user: { pass: "longpassword4" } }, "longpassword4"],
  ["token", { token: "eyJhbGci.eyJzdWIi.c2ln" }, "eyJ"],
  ["connection string", { uri: SECRET }, /hunter2|internal-host/],
];

for (const path of ["/throw", "/throw-late"]) {
  test(`submitted values are never logged (${path})`, async () => {
    for (const [name, body, secret] of SUBMITTED) {
      logged = [];
      // The worst case: an error repeating the body in every form and property.
      makeError = (sent) => {
        const values = Object.values(sent).map(String).join();
        const text = `${values} ${JSON.stringify(sent)} ${inspect(sent)}`;
        return Object.assign(new TypeError(text, { cause: sent }), {
          code: text,
          keyValue: sent,
        });
      };
      if (path === "/throw") {
        await expectError(post(path, body), 500, SERVER_ERROR);
      } else {
        await expectCutOff(post(path, body));
      }
      await waitForLogs();
      assert.equal(logged.length, 1, name);
      assert.equal(logged[0].length, 1, name);
      assert.match(logged[0][0], SAFE_LOG, name);
      const found = secret instanceof RegExp ? secret : { test: (t) => t.includes(secret) };
      assert.ok(!found.test(logged[0][0]), name);
    }
  });
}

test("logs keep the error type, a safe code and the location", async () => {
  makeError = () => Object.assign(new RangeError("x"), { code: "ECONNREFUSED" });
  await expectError(post("/throw", {}), 500, SERVER_ERROR);
  assert.match(
    logged[0][0],
    /^Unexpected error: RangeError \(code ECONNREFUSED\)\n {4}at tests.middleware\.test\.js:\d+/
  );
});

test("malformed errors give a general 500 and never crash the handler", async () => {
  const broken = {
    get stack() {
      throw new Error(SECRET);
    },
    get status() {
      throw new Error(SECRET);
    },
  };
  const brokenError = Object.defineProperty(new Error("x"), "stack", {
    get() {
      throw new Error(SECRET);
    },
  });
  const values = [Object.create(null), broken, brokenError, 42, Symbol("x")];
  for (const value of values) {
    logged = [];
    makeError = () => value;
    await expectError(post("/throw", {}), 500, SERVER_ERROR);
    await waitForLogs();
    assert.equal(logged.length, 1);
    assert.match(logged[0][0], /^Unexpected error: (not an Error object|no details available)$/);
  }

  // Even a failing console must not stop the response.
  console.error = () => {
    throw new Error(SECRET);
  };
  makeError = () => new Error(SECRET);
  await expectError(post("/throw", {}), 500, SERVER_ERROR);
});

test("only 4xx AppErrors show their message", async () => {
  const statuses = [undefined, null, "400", NaN, 0, 200, 399, 400.5, 500, 503, 1000];
  for (const status of statuses) {
    logged = [];
    makeError = () => new AppError(status, SECRET, { field: SECRET });
    await expectError(post("/throw", {}), 500, SERVER_ERROR);
    assert.equal(logged.length, 1, String(status));
    assert.match(logged[0][0], SAFE_LOG);
  }
  makeError = () => new AppError(422, "Shown", { field: "Also shown" });
  await expectError(post("/throw", {}), 422, {
    message: "Shown",
    errors: { field: "Also shown" },
  });
  // Errors from other code get the standard text, even if marked as safe.
  makeError = () => Object.assign(new Error(SECRET), { status: 415, expose: true });
  await expectError(post("/throw", {}), 415, { message: "Unsupported Media Type" });
});

test("responses that cannot be turned into JSON become a general 500", async () => {
  const circular = {};
  circular.self = circular;
  const throwing = {
    toJSON() {
      throw new Error(SECRET);
    },
  };
  for (const value of [10n, circular, throwing]) {
    logged = [];
    makeError = () => new AppError(400, SECRET, { field: value });
    const response = await post("/throw", {});
    assert.match(response.headers.get("content-type"), /^application\/json/);
    await expectError(response, 500, SERVER_ERROR);
    await waitForLogs();
    // One entry, for the original error. The JSON failure is not logged.
    assert.equal(logged.length, 1);
    assert.match(logged[0][0], SAFE_LOG);
    assert.match(logged[0][0], /^Unexpected error: AppError\n/);
  }
});

test("only recognised error codes are logged", async () => {
  const withCode = (error, code) => Object.assign(error, { code });
  const mongoError = (code) => new MongoServerError({ message: SECRET, code });
  const firstLine = async (error) => {
    logged = [];
    makeError = () => error;
    await expectError(post("/throw", {}), 500, SERVER_ERROR);
    assert.equal(logged.length, 1);
    assert.match(logged[0][0], SAFE_LOG);
    return logged[0][0].split("\n")[0];
  };

  const unknown = ["123456", 123456, "8000", 8000, "EMYPASSWORD", "Passw0rd", ["EPIPE"]];
  for (const code of unknown) {
    const line = await firstLine(withCode(new Error(SECRET), code));
    assert.equal(line, "Unexpected error: Error", String(code));
  }
  for (const code of [123456, "8000"]) {
    assert.equal(await firstLine(mongoError(code)), "Unexpected error: MongoServerError");
  }

  assert.equal(
    await firstLine(withCode(new Error(SECRET), "ETIMEDOUT")),
    "Unexpected error: Error (code ETIMEDOUT)"
  );
  assert.equal(
    await firstLine(mongoError(8000)),
    "Unexpected error: MongoServerError (code 8000)"
  );
});
