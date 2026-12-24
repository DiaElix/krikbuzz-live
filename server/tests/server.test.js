require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const User = require("../models/User");

const PORT = "5987"; // not 5000, so a running dev server does not clash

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

  let indexReady = false;
  User.init = async () => {
    indexReady = true;
  };
  process.env.PORT = PORT;
  require("../server");
  const response = await fetchWhenReady(`http://127.0.0.1:${PORT}/`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).status, "Backend is running");
  assert.ok(indexReady); // the server waited for the unique email index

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
  }

  assert.deepEqual(mongoose.modelNames().sort(), [
    "Commentary",
    "Delivery",
    "Innings",
    "Match",
    "Player",
    "Team",
    "User",
  ]);
});
