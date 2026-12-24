const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const express = require("express");
const jwt = require("jsonwebtoken");
const { checkJwtSecret, createToken, readToken } = require("../utils/token");
const redact = require("../utils/redact");
const requireStrings = require("../middleware/requireStrings");
const requireAuth = require("../middleware/requireAuth");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");
const Player = require("../models/Player");

const SECRET = process.env.JWT_SECRET;
const DATABASE_URI = process.env.MONGODB_URI;
const HASH = "$2b$12$" + "a".repeat(53); // shaped like a bcrypt hash
const user = { _id: newId(), name: "Asha", email: "asha@example.com" };

// Stands in for the database: finds only the user above.
let queries;
const findUser = async (filter, options) => {
  queries.push(options);
  return String(filter._id) === String(user._id) ? { ...user } : null;
};

const app = express();
app.use(express.json());
app.post("/fields", requireStrings("email", "password"), (req, res) =>
  res.json({ ok: true })
);
app.post("/users", async (req, res) => {
  await new User(req.body).validate();
  res.json({ ok: true });
});
app.post("/players", async (req, res) => {
  await new Player(req.body).validate();
  res.json({ ok: true });
});
app.get("/private", requireAuth, (req, res) => res.json(req.user));
app.use(errorHandler);

let server;
let logged;
const realConsoleError = console.error;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.beforeEach(() => {
  queries = [];
  logged = [];
  User.collection.findOne = findUser;
  console.error = (...args) => logged.push(args.join(" "));
});
test.afterEach(() => {
  console.error = realConsoleError;
  process.env.JWT_SECRET = SECRET;
  process.env.MONGODB_URI = DATABASE_URI;
});
test.after(() => server.close());

const send = async (url, options) => {
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}${url}`,
    options
  );
  return [response.status, await response.json()];
};
const post = (url, body) =>
  send(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const getPrivate = (authorization) =>
  send("/private", { headers: authorization ? { authorization } : {} });

const invalid = (errors) => [400, { message: "Validation failed", errors }];
const PLEASE_LOG_IN = [401, { message: "Please log in" }];

test("tokens hold only the user ID and times, and last one day", () => {
  const token = createToken(user._id);
  const payload = jwt.decode(token);
  assert.deepEqual(Object.keys(payload).sort(), ["exp", "iat", "sub"]);
  assert.equal(payload.sub, String(user._id));
  assert.equal(payload.exp - payload.iat, 24 * 60 * 60);
  assert.equal(readToken(token), String(user._id));
});

test("a missing or short JWT secret is rejected without showing it", () => {
  checkJwtSecret(); // the test secret is long enough
  for (const bad of [undefined, "", "too-short", " ".repeat(40)]) {
    if (bad === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = bad;
    assert.throws(checkJwtSecret, {
      message: "JWT_SECRET must be set to at least 32 characters",
    });
  }
});

test("the server stops before connecting if the JWT secret is weak", async () => {
  const script = path.join(__dirname, "../server.js");
  const env = { ...process.env, JWT_SECRET: "too-short" };
  // Runs in the temp folder so that it cannot find the project's .env.
  const options = { cwd: os.tmpdir(), env, timeout: 20000 };
  const [error, output] = await new Promise((resolve) =>
    execFile(process.execPath, [script], options, (err, out, errOut) =>
      resolve([err, out + errOut])
    )
  );
  assert.equal(error?.code, 1);
  assert.match(output, /JWT_SECRET must be set to at least 32 characters/);
  assert.doesNotMatch(output, /too-short|MongoDB connection failed/);
});

test("requireStrings accepts text and rejects everything else", async () => {
  assert.deepEqual(await post("/fields", { email: "a", password: "b" }), [
    200,
    { ok: true },
  ]);
  assert.deepEqual(
    await post("/fields", { email: { $gt: "" }, password: ["my-secret"] }),
    invalid({ email: "email must be text", password: "password must be text" })
  );
  const missing = invalid({
    email: "email is required",
    password: "password is required",
  });
  assert.deepEqual(await post("/fields", { email: "  ", password: null }), missing);
  assert.deepEqual(await send("/fields", { method: "POST" }), missing); // no body
});

test("validation errors never repeat submitted values", async () => {
  const long = "my-secret".repeat(40);
  assert.deepEqual(
    await post("/users", { name: long, email: `${long}@b.co`, password: long }),
    invalid({
      name: "Name must be at most 100 characters",
      email: "Email must be at most 254 characters",
      password: "Password must be at most 72 bytes",
    })
  );
  // Mongoose's own default message for this would include the value.
  assert.deepEqual(
    await post("/players", { name: "P", role: "my-secret", team: newId() }),
    invalid({ role: "Invalid value" })
  );
});

test("requireAuth loads the user without asking for the password", async () => {
  const expected = [200, { ...user, _id: String(user._id), role: "user" }];
  const token = createToken(user._id);
  assert.deepEqual(await getPrivate(`Bearer ${token}`), expected);
  assert.deepEqual(await getPrivate(`bearer ${token}`), expected);
  assert.deepEqual(queries[0].projection, { password: 0 });
});

test("requireAuth rejects missing, malformed and forged tokens", async () => {
  const sub = String(user._id);
  const token = createToken(sub);
  const [header, , signature] = token.split(".");
  const otherPayload = createToken(newId()).split(".")[1];
  const bad = [
    undefined,
    token, // no "Bearer"
    `Basic ${token}`,
    "Bearer ",
    "Bearer not-a-token",
    `Bearer ${header}.${otherPayload}.${signature}`, // altered contents
    `Bearer ${jwt.sign({ sub }, "another-secret-of-a-suitable-length", { expiresIn: 60 })}`,
    `Bearer ${jwt.sign({ sub }, "", { algorithm: "none", expiresIn: 60 })}`,
    `Bearer ${jwt.sign({ sub }, SECRET, { algorithm: "HS512", expiresIn: 60 })}`,
    `Bearer ${jwt.sign({ sub }, SECRET)}`, // never expires
    ...["abc", "twelve-chars", `${sub}0`, ""].map(
      (id) => `Bearer ${jwt.sign({ sub: id }, SECRET, { expiresIn: 60 })}`
    ),
    `Bearer ${jwt.sign({}, SECRET, { expiresIn: 60 })}`, // no user ID
  ];
  for (const authorization of bad) {
    assert.deepEqual(await getPrivate(authorization), PLEASE_LOG_IN, authorization);
  }
  assert.equal(queries.length, 0); // rejected before reaching the database
});

test("requireAuth rejects expired tokens and deleted users", async () => {
  const expired = jwt.sign({ sub: String(user._id) }, SECRET, { expiresIn: -1 });
  assert.deepEqual(await getPrivate(`Bearer ${expired}`), [
    401,
    { message: "Session expired. Please log in again." },
  ]);
  const deleted = createToken(newId());
  assert.deepEqual(await getPrivate(`Bearer ${deleted}`), PLEASE_LOG_IN);
});

test("a database failure in requireAuth is a 500, not a login error", async () => {
  User.collection.findOne = async () => {
    throw new Error("connect failed: shard-00.abc.mongodb.net:27017");
  };
  const [status, body] = await getPrivate(`Bearer ${createToken(user._id)}`);
  assert.equal(status, 500);
  assert.deepEqual(Object.keys(body), ["message"]);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /^Unexpected error: Error\n {4}at tests.auth\.test\.js:\d+/);
  assert.doesNotMatch(logged[0], /connect failed|mongodb\.net/);
});

test("startup errors hide secrets, tokens and database details", () => {
  process.env.MONGODB_URI = "mongodb://db1:p%40ss-word@db1.internal:27017,db2.internal/x";
  const cases = [
    [`${SECRET} ${HASH}`, "[hidden] [password hash]"],
    [createToken(user._id), "[token]"],
    [`Bad address ${process.env.MONGODB_URI}`, "Bad address [hidden]"],
    ["mongodb+srv://u:p@host/db", "[database address]"],
    ["ENOTFOUND a-shard-00.abc.mongodb.net:27017", "ENOTFOUND [database address]"],
    ["db1 / p%40ss-word / p@ss-word", "[hidden] / [hidden] / [hidden]"],
    ["db1.internal:27017 db2.internal", "[hidden] [hidden]"],
    ["connection 3 to 159.41.1.2:27017 closed", "connection 3 to [ip address] closed"],
    ["ECONNREFUSED ::1:27017", "ECONNREFUSED [ip address]"],
    ["connect 2001:db8::8a2e:370:7334.", "connect [ip address]"],
    ["Failed at 12:34:56 with code 8000", "Failed at 12:34:56 with code 8000"],
  ];
  for (const [text, expected] of cases) assert.equal(redact(text), expected);

  process.env.MONGODB_URI = "mongodb://user:100%@host.internal/x"; // badly encoded
  assert.equal(redact("100% host.internal"), "[hidden] [hidden]");
  delete process.env.MONGODB_URI;
  assert.equal(redact("ordinary message"), "ordinary message");
});

test("startup errors hide the servers in MONGODB_URI, with or without a port", () => {
  process.env.MONGODB_URI = "mongodb://dbadmin:S3cretPw@prod.internal:27017,mongo:27018/x";
  const cases = [
    ["getaddrinfo ENOTFOUND prod.internal", "getaddrinfo ENOTFOUND [hidden]"],
    ["Lost prod.internal, then mongo.", "Lost [hidden], then [hidden]."],
    ["Lost PROD.Internal:27017", "Lost [hidden]:27017"],
    ["prod.internal:27017 mongo:27018", "[hidden] [hidden]"],
    ["dbadmin:S3cretPw@prod.internal", "[hidden]:[hidden]@[hidden]"],
    // Only whole names count, and a dot matches only a dot.
    ["mongodb mongo-tools prodXinternal", "mongodb mongo-tools prodXinternal"],
    ["mongodb://u:p@elsewhere/db", "[database address]"],
  ];
  for (const [text, expected] of cases) assert.equal(redact(text), expected);

  process.env.MONGODB_URI = "mongodb+srv://dbadmin:S3cretPw@db.corp.example/x";
  assert.equal(
    redact("querySrv ENOTFOUND _mongodb._tcp.db.corp.example"),
    "querySrv ENOTFOUND [hidden]"
  );
});

test("startup errors hide servers that are not in MONGODB_URI", () => {
  const cases = [
    ["getaddrinfo ENOTFOUND shard-00.corp.example", "getaddrinfo ENOTFOUND [hidden]"],
    ["getaddrinfo EAI_AGAIN db", "getaddrinfo EAI_AGAIN [hidden]"],
    ["connection 3 to other.internal:27017 closed", "connection 3 to [hidden] closed"],
    ["Server at db:27017 reports wire version 5", "Server at [hidden] reports wire version 5"],
    [
      "Host: a.internal. is not in the cert's altnames: DNS:b.internal, DNS:*.corp.example",
      "Host: [hidden] is not in the cert's altnames: DNS:[hidden], DNS:[hidden]",
    ],
    ["Host: a.internal. is not cert's CN: b.internal", "Host: [hidden] is not cert's CN: [hidden]"],
    // More exact labels are kept, and so are ordinary messages.
    ["connect ECONNREFUSED 10.1.2.3:27017", "connect ECONNREFUSED [ip address]"],
    ["connect ECONNREFUSED fe80:1234::1:27017", "connect ECONNREFUSED [ip address]"],
    ["getaddrinfo ENOTFOUND a.abc.mongodb.net", "getaddrinfo ENOTFOUND [database address]"],
    ["bad auth : Authentication failed.", "bad auth : Authentication failed."],
    ["Server selection timed out after 30000 ms", "Server selection timed out after 30000 ms"],
    ["JWT_SECRET must be set to at least 32 characters", "JWT_SECRET must be set to at least 32 characters"],
  ];
  for (const [text, expected] of cases) assert.equal(redact(text), expected);
});
