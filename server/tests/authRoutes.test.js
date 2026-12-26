const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const bcrypt = require("bcryptjs");
const express = require("express");
const jwt = require("jsonwebtoken");
const { MongoServerError } = require("mongoose").mongo;
const { createToken } = require("../utils/token");
const authRoutes = require("../routes/authRoutes");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");

const PASSWORD = "correct-horse";
const ASHA = { name: "Asha", email: "asha@example.com", password: PASSWORD };

// Stands in for the database. Like MongoDB, it refuses a repeated email and
// leaves out the password when the query asks for that.
let users;
const insertOne = async (doc) => {
  if (users.some((user) => user.email === doc.email)) {
    throw new MongoServerError({
      message: `E11000 duplicate key error dup key: { email: "${doc.email}" }`,
      code: 11000,
      keyPattern: { email: 1 },
      keyValue: { email: doc.email },
    });
  }
  users.push({ ...doc });
  return { acknowledged: true, insertedId: doc._id };
};
const findOne = async (filter, options) => {
  const found = users.find((user) =>
    Object.entries(filter).every(([key, value]) => String(user[key]) === String(value))
  );
  if (!found) return null;
  const { password, ...rest } = found;
  return options?.projection?.password === 0 ? rest : { ...found };
};

const app = express();
app.use(express.json());
app.use("/api/auth", authRoutes);
app.use(errorHandler);

const LOG_METHODS = ["log", "info", "warn", "error"];
const realConsole = { ...console };
let logged;
let server;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.beforeEach(() => {
  users = [];
  logged = [];
  User.collection.insertOne = insertOne;
  User.collection.findOne = findOne;
  for (const method of LOG_METHODS) {
    console[method] = (...args) => logged.push(args.map(String).join(" "));
  }
});
test.afterEach(() => Object.assign(console, realConsole));
test.after(() => server.close());

// Every response is checked for passwords and hashes.
const send = async (path, options) => {
  const url = `http://127.0.0.1:${server.address().port}/api/auth${path}`;
  const response = await fetch(url, options);
  const text = await response.text();
  assert.doesNotMatch(text, /\$2[aby]\$|correct-horse/);
  return [response.status, JSON.parse(text)];
};
const post = (path, body) =>
  send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const getMe = (token) =>
  send("/me", { headers: token ? { authorization: `Bearer ${token}` } : {} });

const invalid = (errors) => [400, { message: "Validation failed", errors }];
const WRONG_LOGIN = [401, { message: "Incorrect email or password" }];
const SERVER_ERROR = [500, { message: "Something went wrong. Please try again later." }];

test("registering creates a user and logs them in", async () => {
  const [status, body] = await post("/register", {
    ...ASHA,
    name: "  Asha ",
    email: " Asha@Example.COM ",
  });
  assert.equal(status, 201);
  assert.equal(users.length, 1);
  const user = { _id: String(users[0]._id), name: "Asha", email: "asha@example.com", role: "fan" };
  assert.deepEqual(body, { user, token: body.token });
  assert.equal(jwt.decode(body.token).sub, user._id);
  assert.deepEqual(await getMe(body.token), [200, { user }]);

  assert.ok(await bcrypt.compare(PASSWORD, users[0].password));
  assert.deepEqual(logged, []);
});

test("registering ignores fields that were not asked for", async () => {
  const extras = { _id: String(newId()), role: "admin", createdAt: "2000-01-01" };
  const [status, body] = await post("/register", { ...ASHA, ...extras });
  assert.equal(status, 201);
  assert.notEqual(body.user._id, extras._id);
  assert.equal(users[0].role, "user");
  assert.notEqual(users[0].createdAt.getFullYear(), 2000);
});

test("registering with a used email returns 409", async () => {
  await post("/register", ASHA);
  const again = { ...ASHA, name: "Other", email: "ASHA@example.com" };
  assert.deepEqual(await post("/register", again), [
    409,
    { message: "Record already exists", errors: { email: "Already in use" } },
  ]);
  assert.equal(users.length, 1);
  assert.equal(users[0].name, "Asha");
});

test("registering with bad input returns 400 and saves nothing", async () => {
  const cases = [
    [{}, { name: "name is required", email: "email is required", password: "password is required" }],
    [{ ...ASHA, name: "  " }, { name: "name is required" }],
    [{ ...ASHA, name: "x".repeat(101) }, { name: "Name must be at most 100 characters" }],
    [{ ...ASHA, email: "nope" }, { email: "Please enter a valid email" }],
    [{ ...ASHA, email: { $gt: "" } }, { email: "email must be text" }],
    [{ ...ASHA, password: "short" }, { password: "Password must be at least 8 characters" }],
    [{ ...ASHA, password: "é".repeat(40) }, { password: "Password must be at most 72 bytes" }],
    [{ ...ASHA, password: 1234567890 }, { password: "password must be text" }],
  ];
  for (const [body, errors] of cases) {
    assert.deepEqual(await post("/register", body), invalid(errors));
  }
  assert.deepEqual(await post("/register", '{"password": "correct-horse" oops'), [
    400,
    { message: "Request body is not valid JSON" },
  ]);
  assert.equal(users.length, 0);
  assert.deepEqual(logged, []);
});

test("logging in returns the user and a working token", async () => {
  const [, registered] = await post("/register", ASHA);
  for (const email of [ASHA.email, " ASHA@Example.com "]) {
    const [status, body] = await post("/login", { email, password: PASSWORD });
    assert.equal(status, 200);
    assert.deepEqual(body, { user: registered.user, token: body.token });
    assert.deepEqual(await getMe(body.token), [200, { user: registered.user }]);
  }
  assert.deepEqual(logged, []);
});

test("new passwords are saved with cost 10, and older ones with cost 12 still work", async () => {
  await post("/register", ASHA);
  assert.equal(bcrypt.getRounds(users[0].password), 10);
  users[0].password = await bcrypt.hash(PASSWORD, 12);
  assert.equal((await post("/login", { email: ASHA.email, password: PASSWORD }))[0], 200);
  assert.deepEqual(await post("/login", { email: ASHA.email, password: "wrong-password" }), WRONG_LOGIN);
  assert.equal(bcrypt.getRounds(users[0].password), 12); // logging in changes nothing
});

test("failed logins look the same whether or not the email exists", async () => {
  await post("/register", ASHA);
  const compared = [];
  const { comparePassword } = User.prototype;
  User.prototype.comparePassword = function (candidate) {
    compared.push(this.password);
    return comparePassword.call(this, candidate);
  };
  try {
    const attempts = [
      { email: ASHA.email, password: "wrong-password" },
      { email: ASHA.email, password: PASSWORD.toUpperCase() },
      { email: ASHA.email, password: users[0].password }, // the hash itself
      { email: "nobody@example.com", password: PASSWORD },
      { email: "not-an-email", password: PASSWORD },
    ];
    for (const attempt of attempts) {
      assert.deepEqual(await post("/login", attempt), WRONG_LOGIN);
    }
    // Every attempt did one comparison of equal cost, so timing is similar too.
    assert.equal(compared.length, attempts.length);
    const cost = bcrypt.getRounds(users[0].password);
    for (const hash of compared) assert.equal(bcrypt.getRounds(hash), cost);
  } finally {
    User.prototype.comparePassword = comparePassword;
  }
  assert.deepEqual(logged, []);
});

test("logging in with bad input returns 400, including query injection", async () => {
  await post("/register", ASHA);
  const cases = [
    [{}, { email: "email is required", password: "password is required" }],
    [{ email: { $gt: "" }, password: PASSWORD }, { email: "email must be text" }],
    [{ email: ASHA.email, password: { $ne: "" } }, { password: "password must be text" }],
    [{ email: [ASHA.email], password: PASSWORD }, { email: "email must be text" }],
  ];
  for (const [body, errors] of cases) {
    assert.deepEqual(await post("/login", body), invalid(errors));
  }
});

test("/me needs a valid token for a user who still exists", async () => {
  const [, { user, token }] = await post("/register", ASHA);
  const PLEASE_LOG_IN = [401, { message: "Please log in" }];
  assert.deepEqual(await getMe(), PLEASE_LOG_IN);
  assert.deepEqual(await getMe(`${token}x`), PLEASE_LOG_IN);
  assert.deepEqual(await getMe(createToken(newId())), PLEASE_LOG_IN);

  const secret = process.env.JWT_SECRET;
  const expired = jwt.sign({ sub: user._id }, secret, { expiresIn: -1 });
  assert.deepEqual(await getMe(expired), [
    401,
    { message: "Session expired. Please log in again." },
  ]);

  users = []; // the account is deleted
  assert.deepEqual(await getMe(token), PLEASE_LOG_IN);
});

test("database failures return 500 without exposing or logging details", async () => {
  const [, { token }] = await post("/register", ASHA);
  const fail = async () => {
    throw new Error(`Lost shard-00.abc.mongodb.net while saving ${PASSWORD}`);
  };
  User.collection.insertOne = fail;
  User.collection.findOne = fail;
  assert.deepEqual(await post("/register", ASHA), SERVER_ERROR);
  assert.deepEqual(await post("/login", ASHA), SERVER_ERROR);
  assert.deepEqual(await getMe(token), SERVER_ERROR);
  assert.equal(logged.length, 3);
  assert.doesNotMatch(logged.join(), /correct-horse|asha@|mongodb\.net|Lost/);
});
