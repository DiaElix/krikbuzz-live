// Runs the auth routes against a real MongoDB on this computer. Skipped unless
// TEST_MONGODB_URI is set, and it refuses any address that is not local.
const { newId } = require("./setup");
const { getTestMongoUri, isLocalMongo } = require("./localMongo");
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { execFile } = require("node:child_process");
const express = require("express");
const mongoose = require("mongoose");
const authRoutes = require("../routes/authRoutes");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");

const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";

const app = express();
app.use(express.json());
app.use("/api/auth", authRoutes);
app.use(errorHandler);

let server;
test.before(async () => {
  if (skip) return;
  // setup.js blocks mongoose.connect(), so open the connection directly. It uses
  // a new database, and "directConnection" stops it from finding other servers.
  await mongoose.connection.openUri(uri, {
    dbName: `authtest_${newId()}`,
    directConnection: true,
  });
  await User.init(); // builds the unique email index
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
});
test.after(async () => {
  if (!server) return;
  server.close();
  await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

const send = async (path, options) => {
  const url = `http://127.0.0.1:${server.address().port}/api/auth${path}`;
  const response = await fetch(url, options);
  return [response.status, await response.json()];
};
const post = (path, body) =>
  send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

test("register, login and /me work with a real database", { skip }, async () => {
  const details = { name: "Asha", email: "Asha@Example.com", password: "correct-horse" };
  const [status, { user }] = await post("/register", details);
  assert.equal(status, 201);
  assert.equal(user.email, "asha@example.com");

  const stored = await User.collection.findOne({ email: user.email });
  assert.match(stored.password, /^\$2[aby]\$12\$/);
  assert.equal((await User.findById(user._id)).password, undefined);

  const [loginStatus, login] = await post("/login", details);
  assert.equal(loginStatus, 200);
  const wrong = await post("/login", { ...details, password: "wrong-password" });
  assert.equal(wrong[0], 401);

  const headers = { authorization: `Bearer ${login.token}` };
  assert.deepEqual(await send("/me", { headers }), [200, { user }]);
  await User.deleteOne({ _id: user._id });
  assert.equal((await send("/me", { headers }))[0], 401);
});

test("simultaneous registrations create one account", { skip }, async () => {
  const details = { name: "B", email: "b@example.com", password: "correct-horse" };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => post("/register", details))
  );
  const statuses = results.map(([status]) => status).sort();
  assert.deepEqual(statuses, [201, 409, 409, 409, 409]);
  assert.equal(await User.countDocuments({ email: details.email }), 1);
});

// The tests below need no database.
const REMOTE = [
  "mongodb+srv://user:FAKEPASS@cluster.invalid/db",
  "mongodb://user:FAKEPASS@cluster.invalid:27017/db",
  "mongodb://cluster.invalid:27017",
  "mongodb://localhost:FAKEPASS@cluster.invalid:27017", // localhost as username
  "mongodb://127.0.0.1:27017@cluster.invalid", // looks like a host and port
  "mongodb://user:localhost@cluster.invalid:27017", // localhost as password
  "mongodb://user:FAKEPASS%40localhost:27017@cluster.invalid",
  "mongodb://localhost.cluster.invalid:27017",
  "mongodb://cluster.invalid:27017/localhost",
  "mongodb://cluster.invalid:27017/?appName=mongodb://localhost:27017",
  "mongodb://127.0.0.1:27017,cluster.invalid:27017", // a second server
  "mongodb+srv://localhost:27017",
];
const MALFORMED = [
  undefined,
  "",
  "localhost",
  "localhost:27017",
  "http://localhost:27017",
  "mongodb://",
  "mongodb://localhost", // no port
  "mongodb://localhost:",
  "mongodb://localhost:0",
  "mongodb://localhost:65536",
  "mongodb://localhost:port",
  "mongodb://127.0.0.1:27017\n",
  " mongodb://127.0.0.1:27017",
  "mongodb://127.0.0.1:27017/\nmongodb://cluster.invalid:27017",
  "mongodb://127a0b0c1:27017",
];

test("only MongoDB addresses on this computer are accepted", () => {
  for (const host of ["127.0.0.1", "localhost"]) {
    for (const end of [":27017", ":27017/", ":1", ":65535"]) {
      assert.ok(isLocalMongo(`mongodb://${host}${end}`), host + end);
    }
  }
  for (const bad of [...REMOTE, ...MALFORMED]) {
    assert.equal(isLocalMongo(bad), false, JSON.stringify(bad));
  }
});

// Skipped when an address is set, so the files started here cannot start more.
const skipNested = uri ? "runs only when TEST_MONGODB_URI is not set" : false;

for (const file of ["auth.db.test.js", "seed.db.test.js"]) {
  test(`${file} refuses a remote address without printing it`, { skip: skipNested }, async () => {
    const secretUri = "mongodb://localhost:FAKEPASS@cluster.invalid:27017";
    const env = { ...process.env, TEST_MONGODB_URI: secretUri };
    delete env.NODE_TEST_CONTEXT; // makes the test print a normal report
    const [error, output] = await new Promise((resolve) =>
      execFile(process.execPath, [path.join(__dirname, file)], { env, timeout: 20000 },
        (err, out, errOut) => resolve([err, out + errOut]))
    );
    assert.equal(error?.code, 1);
    assert.match(output, /TEST_MONGODB_URI must look like/);
    assert.ok(!/FAKEPASS|cluster\.invalid/.test(output), "the address was printed");
  });
}
