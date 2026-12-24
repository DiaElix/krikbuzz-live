const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const test = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { PassThrough } = require("node:stream");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const requireAuth = require("../middleware/requireAuth");
const requireAdmin = require("../middleware/requireAdmin");
const errorHandler = require("../middleware/errorHandler");
const { createToken } = require("../utils/token");
const { makeAdmin, confirmInTerminal } = require("../scripts/makeAdmin");
const User = require("../models/User");

const makeUser = (name, extra) => ({
  _id: newId(),
  name,
  email: `${name}@example.com`,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  ...extra,
});

const app = express();
app.get("/admin", requireAuth, requireAdmin, (req, res) => res.json({ ok: true }));
app.get("/forgot-auth", requireAdmin, (req, res) => res.json({ ok: true }));
app.use(errorHandler);

let server;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.after(() => server.close());

const get = async (url, token) => {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { headers });
  return [response.status, await response.json()];
};
const OK = [200, { ok: true }];
const FORBIDDEN = [403, { message: "Administrators only" }];

test("new users and older records without a role are ordinary users", async () => {
  const details = { name: "A", email: "a@example.com", password: "long-enough" };
  assert.equal(new User(details).role, "user");
  assert.equal(User.hydrate(makeUser("old")).role, "user");

  await new User({ ...details, role: "admin" }).validate();
  for (const role of ["superadmin", "Admin", ""]) {
    await assert.rejects(new User({ ...details, role }).validate(), /role/, role);
  }
});

test("requireAdmin lets in admins and nobody else", async () => {
  const admin = makeUser("admin", { role: "admin" });
  const others = [
    makeUser("ordinary", { role: "user" }),
    makeUser("older"), // saved before roles existed
    makeUser("empty", { role: null }),
    makeUser("unknown", { role: "superadmin" }),
    makeUser("capital", { role: "Admin" }),
    makeUser("list", { role: ["admin"] }),
  ];
  fakeCollection(User, [admin, ...others]);
  assert.deepEqual(await get("/admin", createToken(admin._id)), OK);
  for (const user of others) {
    assert.deepEqual(await get("/admin", createToken(user._id)), FORBIDDEN, user.name);
  }

  const PLEASE_LOG_IN = [401, { message: "Please log in" }];
  assert.deepEqual(await get("/admin"), PLEASE_LOG_IN);
  assert.deepEqual(await get("/admin", createToken(newId())), PLEASE_LOG_IN);
});

test("a role written inside a token has no effect", async () => {
  const user = makeUser("ordinary", { role: "user" });
  fakeCollection(User, [user]);
  const claims = { sub: String(user._id), role: "admin" };
  const token = jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: 60 });
  assert.deepEqual(await get("/admin", token), FORBIDDEN);
  assert.ok(!("role" in jwt.decode(createToken(user._id))));
});

test("role changes apply to tokens that already exist", async () => {
  const user = makeUser("changing", { role: "user" });
  const token = createToken(user._id);
  for (const [role, expected] of [["user", FORBIDDEN], ["admin", OK], ["user", FORBIDDEN]]) {
    fakeCollection(User, [{ ...user, role }]);
    assert.deepEqual(await get("/admin", token), expected);
  }
});

test("requireAdmin refuses everyone if requireAuth was forgotten", async () => {
  const admin = makeUser("admin", { role: "admin" });
  fakeCollection(User, [admin]);
  assert.deepEqual(await get("/forgot-auth", createToken(admin._id)), FORBIDDEN);
});

// Records what makeAdmin writes, and which user it asked about.
const runMakeAdmin = async (email, { answer = true, matchedCount = 1 } = {}) => {
  const writes = [];
  const asked = [];
  User.collection.updateOne = async (filter, update) => {
    writes.push([filter, update]);
    return { acknowledged: true, matchedCount, modifiedCount: matchedCount };
  };
  const [succeeded, message] = await makeAdmin(email, async (user) => {
    asked.push(user.email);
    return answer;
  });
  return { succeeded, message, writes, asked };
};

test("make-admin changes only the role of the confirmed user", async () => {
  const user = makeUser("asha"); // an older record without a role
  fakeCollection(User, [makeUser("other"), user]);
  const result = await runMakeAdmin(" ASHA@Example.com ");
  assert.deepEqual([result.succeeded, result.asked], [true, ["asha@example.com"]]);

  assert.equal(result.writes.length, 1);
  const [filter, { $set, ...rest }] = result.writes[0];
  assert.deepEqual([String(filter._id), filter.email], [String(user._id), user.email]);
  const { updatedAt, ...changed } = $set;
  assert.deepEqual(changed, { role: "admin" });
  // Mongoose adds this so that a missing createdAt is never overwritten.
  assert.deepEqual(Object.keys(rest).filter((key) => key !== "$setOnInsert"), []);
});

test("make-admin writes nothing when it should not", async () => {
  fakeCollection(User, [makeUser("asha"), makeUser("boss", { role: "admin" })]);

  const unknown = await runMakeAdmin("nobody@example.com");
  assert.deepEqual([unknown.succeeded, unknown.asked, unknown.writes], [false, [], []]);
  assert.match(unknown.message, /must register first/);

  const already = await runMakeAdmin("boss@example.com");
  assert.deepEqual([already.succeeded, already.asked, already.writes], [true, [], []]);

  const cancelled = await runMakeAdmin("asha@example.com", { answer: false });
  assert.deepEqual([cancelled.succeeded, cancelled.writes], [false, []]);
  assert.match(cancelled.message, /Nothing was changed/);
});

test("make-admin reports a user who disappeared before the change", async () => {
  fakeCollection(User, [makeUser("asha")]);
  const { succeeded, message } = await runMakeAdmin("asha@example.com", { matchedCount: 0 });
  assert.equal(succeeded, false);
  assert.match(message, /Nothing was changed/);
});

// Runs makeAdmin with the real confirmation step, but with a pretend terminal and
// database. "whenAsked" receives the terminal once the question is showing.
const runWithTerminal = async (whenAsked) => {
  const user = makeUser("asha");
  fakeCollection(User, [makeUser("other"), user]);
  const writes = [];
  User.collection.updateOne = async (filter, update) => {
    writes.push([String(filter._id), update.$set.role]);
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
  };
  const created = [];
  User.collection.insertOne = async (doc) => created.push(doc);

  const [input, output] = [new PassThrough(), new PassThrough()];
  let shown = "";
  output.on("data", (chunk) => {
    shown += chunk;
    if (shown.endsWith("administrator: ")) whenAsked(input, shown, writes);
  });

  const realName = mongoose.connection.name;
  mongoose.connection.name = "pretend-db";
  try {
    const [succeeded, message] = await makeAdmin(user.email, (found) =>
      confirmInTerminal(found, input, output)
    );
    return { succeeded, message, writes, created, shown, id: String(user._id) };
  } finally {
    mongoose.connection.name = realName;
  }
};

test('typing exactly "yes" promotes the user', async () => {
  const result = await runWithTerminal((input) => input.end("yes\n"));
  assert.equal(result.succeeded, true);
  assert.deepEqual(result.writes, [[result.id, "admin"]]);
  assert.deepEqual(result.created, []);
});

for (const [name, typed] of [
  ["YES", "YES\n"],
  ["Yes", "Yes\n"],
  ["no", "no\n"],
  ["an empty line", "\n"],
  ["no input at all", ""],
  ["yes with a space after it", "yes \n"],
  ["yes with a space before it", " yes\n"],
  ["y", "y\n"],
]) {
  test(`make-admin is cancelled by: ${name}`, async () => {
    const result = await runWithTerminal((input) => input.end(typed));
    assert.equal(result.succeeded, false);
    assert.equal(result.message, "Cancelled. Nothing was changed.");
    assert.deepEqual([result.writes, result.created], [[], []]);
  });
}

test("the user and database are shown before the question, and nothing else", async () => {
  let shownFirst;
  const { shown } = await runWithTerminal((input, soFar, writes) => {
    shownFirst = soFar;
    assert.deepEqual(writes, []); // nothing is written before the answer
    input.end("no\n");
  });
  // Comparing the whole text means that no address or password can slip in.
  assert.equal(
    shownFirst,
    "User: asha@example.com (registered: 2026-01-01T00:00:00.000Z)\n" +
      "Database: pretend-db\n" +
      'Type "yes" to make this user an administrator: '
  );
  assert.equal(shown, shownFirst);
});

test("the make-admin command needs exactly one email, before connecting", async () => {
  const script = path.join(__dirname, "../scripts/makeAdmin.js");
  for (const args of [[], ["asha"], ["a@example.com", "b@example.com"]]) {
    // Runs in the temp folder so that it cannot find the project's .env.
    const [error, output] = await new Promise((resolve) =>
      execFile(process.execPath, [script, ...args], { cwd: os.tmpdir(), timeout: 20000 },
        (err, out, errOut) => resolve([err, out + errOut]))
    );
    assert.equal(error?.code, 1);
    assert.match(output, /Usage: npm run make-admin/);
    assert.doesNotMatch(output, /MongoDB/);
  }
});
