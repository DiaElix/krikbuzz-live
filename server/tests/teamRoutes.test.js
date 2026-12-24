const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const teamRoutes = require("../routes/teamRoutes");
const errorHandler = require("../middleware/errorHandler");
const Team = require("../models/Team");
const Player = require("../models/Player");

const [indId, ausId, kohliId, bumrahId, smithId] = Array.from({ length: 5 }, newId);
const date = new Date("2026-01-01T00:00:00Z");
const HIDDEN = { createdAt: date, updatedAt: date, __v: 0, notes: "private" };

const TEAMS = [
  // Team.players names the wrong player, to prove that it is not used.
  { _id: indId, name: "India", shortName: "IND", country: "India", logo: "", players: [smithId], ...HIDDEN },
  { _id: ausId, name: "Australia", shortName: "AUS", country: "Australia", ...HIDDEN }, // no logo saved
];
const PLAYERS = [
  { _id: kohliId, name: "Virat Kohli", role: "Batsman", battingStyle: "Right-handed", team: indId, ...HIDDEN },
  { _id: smithId, name: "Steve Smith", role: "Batsman", battingStyle: "Right-handed", bowlingStyle: "", team: ausId, ...HIDDEN },
  { _id: bumrahId, name: "Jasprit Bumrah", role: "Bowler", battingStyle: "Right-handed", bowlingStyle: "Right-arm fast", team: indId, ...HIDDEN },
];

const INDIA = { _id: String(indId), name: "India", shortName: "IND", country: "India", logo: "" };
const AUSTRALIA = { _id: String(ausId), name: "Australia", shortName: "AUS", country: "Australia", logo: "" };

const app = express();
app.use("/api/teams", teamRoutes);
app.use(errorHandler);

let server;
let teamQueries;
let logged;
const realConsoleError = console.error;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.beforeEach(() => {
  teamQueries = fakeCollection(Team, TEAMS);
  fakeCollection(Player, PLAYERS);
  logged = [];
  console.error = (...args) => logged.push(args.join(" "));
});
test.afterEach(() => {
  console.error = realConsoleError;
});
test.after(() => server.close());

const get = async (path, options) => {
  const url = `http://127.0.0.1:${server.address().port}/api/teams${path}`;
  const response = await fetch(url, options);
  return [response.status, await response.json()];
};

test("GET /api/teams lists teams by name, with only public fields", async () => {
  assert.deepEqual(await get(""), [200, { teams: [AUSTRALIA, INDIA] }]);
});

test("GET /api/teams gives an empty list when there are no teams", async () => {
  fakeCollection(Team, []);
  assert.deepEqual(await get(""), [200, { teams: [] }]);
});

test("GET /api/teams/:id includes the squad from Player.team", async () => {
  const batting = { battingStyle: "Right-handed" };
  const players = [
    { _id: String(bumrahId), name: "Jasprit Bumrah", role: "Bowler", ...batting, bowlingStyle: "Right-arm fast" },
    { _id: String(kohliId), name: "Virat Kohli", role: "Batsman", ...batting, bowlingStyle: "" },
  ];
  assert.deepEqual(await get(`/${indId}`), [200, { team: { ...INDIA, players } }]);
});

test("GET /api/teams/:id gives an empty squad for a team without players", async () => {
  fakeCollection(Player, []);
  assert.deepEqual(await get(`/${ausId}`), [200, { team: { ...AUSTRALIA, players: [] } }]);
});

test("GET /api/teams/:id rejects malformed IDs without a query", async () => {
  for (const id of ["abc", "twelve-chars", `${indId}0`, "z".repeat(24), "%24ne"]) {
    assert.deepEqual(
      await get(`/${id}`),
      [400, { message: "Invalid ID", errors: { _id: "Invalid ID" } }],
      id
    );
  }
  assert.equal(teamQueries.length, 0);
});

test("GET /api/teams/:id returns 404 for an unknown team", async () => {
  assert.deepEqual(await get(`/${newId()}`), [404, { message: "Team not found" }]);
  assert.deepEqual(logged, []);
});

test("team addresses are read-only and ignore login details", async () => {
  const headers = { authorization: "Bearer not-a-token" };
  assert.equal((await get("", { headers }))[0], 200);
  assert.equal((await get(`/${indId}`, { headers }))[0], 200);

  const { port } = server.address();
  for (const [method, path] of [["POST", ""], ["PATCH", `/${indId}`], ["DELETE", `/${indId}`]]) {
    const response = await fetch(`http://127.0.0.1:${port}/api/teams${path}`, { method });
    assert.equal(response.status, 404, method);
  }
});

test("database failures return a safe 500", async () => {
  const fail = async () => {
    throw new Error("Lost shard-00.abc.mongodb.net");
  };
  Team.collection.find = () => ({ toArray: fail });
  Team.collection.findOne = fail;
  for (const path of ["", `/${indId}`]) {
    assert.deepEqual(await get(path), [
      500,
      { message: "Something went wrong. Please try again later." },
    ]);
  }
  assert.equal(logged.length, 2);
  assert.doesNotMatch(logged.join(), /Lost|mongodb\.net/);
});
