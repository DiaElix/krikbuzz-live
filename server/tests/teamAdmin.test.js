const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const teamRoutes = require("../routes/teamRoutes");
const errorHandler = require("../middleware/errorHandler");
const { createToken } = require("../utils/token");
const User = require("../models/User");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");

const [adminId, userId, indId, ausId, nepId] = Array.from({ length: 5 }, newId);
const ADMIN = createToken(adminId);
const old = new Date("2026-01-01T00:00:00Z");
const LOGO = "https://img.example.com/nep.png";
const NEPAL = { name: "Nepal", shortName: "NEP", country: "Nepal", logo: LOGO };
const KENYA = { name: "Kenya", shortName: "KEN", country: "Kenya" };

const app = express();
app.use(express.json());
app.use("/api/teams", teamRoutes);
app.use(errorHandler);

let server;
let teams;
let teamQueries;
let otherQueries;
let logged;
const realConsoleError = console.error;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.beforeEach(() => {
  const saved = { players: [], createdAt: old, updatedAt: old, __v: 0 };
  teams = [
    { _id: indId, name: "India", shortName: "IND", country: "India", logo: "", ...saved },
    { _id: ausId, name: "Australia", shortName: "AUS", country: "Australia", logo: "", ...saved },
    { _id: nepId, ...NEPAL, ...saved }, // nothing uses this one
  ];
  teamQueries = fakeCollection(Team, teams, { unique: "shortName" });
  otherQueries = [
    fakeCollection(User, [{ _id: adminId, role: "admin" }, { _id: userId, role: "user" }]),
    fakeCollection(Player, [{ _id: newId(), name: "Virat Kohli", team: indId }]),
    fakeCollection(Match, [{ _id: newId(), team1: indId, team2: ausId }]),
  ];
  logged = [];
  console.error = (...args) => logged.push(args.join(" "));
});
test.afterEach(() => {
  console.error = realConsoleError;
  // Whatever happened, only teams may have been written to.
  for (const { writes } of otherQueries) assert.deepEqual(writes, []);
});
test.after(() => server.close());

const send = async (method, path, body, token = ADMIN) => {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/teams${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return [response.status, text ? JSON.parse(text) : null];
};
const invalid = (errors) => [400, { message: "Validation failed", errors }];
const taken = (field) => [
  409,
  { message: "Record already exists", errors: { [field]: "Already in use" } },
];
const WRONG_FIELDS = [400, { message: "Send only these fields: name, shortName, country, logo" }];
const NOT_FOUND = [404, { message: "Team not found" }];
const BAD_ID = [400, { message: "Invalid ID", errors: { _id: "Invalid ID" } }];

test("only admins can create, update or delete teams", async () => {
  const refused = [
    [null, [401, { message: "Please log in" }]],
    ["not-a-token", [401, { message: "Please log in" }]],
    [createToken(newId()), [401, { message: "Please log in" }]], // deleted account
    [createToken(userId), [403, { message: "Administrators only" }]],
  ];
  for (const [token, expected] of refused) {
    assert.deepEqual(await send("POST", "", KENYA, token), expected);
    assert.deepEqual(await send("PATCH", `/${nepId}`, { name: "X" }, token), expected);
    assert.deepEqual(await send("DELETE", `/${nepId}`, undefined, token), expected);
    // Permission comes first, so bad input gives the same answer.
    assert.deepEqual(await send("POST", "", {}, token), expected);
    assert.deepEqual(await send("DELETE", "/bad-id", undefined, token), expected);
  }
  assert.equal(teamQueries.length, 0);
  assert.deepEqual(teamQueries.writes, []);
});

test("POST creates a team and returns only its public fields", async () => {
  const body = { name: " Kenya ", shortName: " ken ", country: " Kenya ", logo: ` ${LOGO} ` };
  const [status, { team }] = await send("POST", "", body);
  assert.equal(status, 201);
  const { _id, ...fields } = team;
  assert.match(_id, /^[0-9a-f]{24}$/);
  assert.deepEqual(fields, { ...KENYA, logo: LOGO });

  assert.deepEqual(teamQueries.writes, ["insertOne"]);
  assert.equal(teams.length, 4);
  assert.equal(String(teams[3]._id), _id);
  assert.equal(teams[3].shortName, "KEN");

  // The logo is optional.
  const other = await send("POST", "", { name: "Oman", shortName: "OMA", country: "Oman" });
  assert.deepEqual([other[0], other[1].team.logo], [201, ""]);
});

test("POST needs a name, short name and country", async () => {
  assert.deepEqual(
    await send("POST", "", undefined),
    invalid({
      name: "name is required",
      shortName: "shortName is required",
      country: "country is required",
    })
  );
  for (const field of ["name", "shortName", "country"]) {
    for (const [value, reason] of [[undefined, "is required"], [null, "is required"], ["  ", "is required"], [5, "must be text"], [{ $gt: "" }, "must be text"]]) {
      assert.deepEqual(
        await send("POST", "", { ...KENYA, [field]: value }),
        invalid({ [field]: `${field} ${reason}` })
      );
    }
  }
  assert.deepEqual(teamQueries.writes, []);
});

test("POST and PATCH refuse unsupported fields without repeating them", async () => {
  const extras = { players: [String(newId())], _id: String(newId()), createdAt: "2000-01-01", nmae: "x", $set: {} };
  for (const [field, value] of Object.entries(extras)) {
    assert.deepEqual(await send("POST", "", { ...KENYA, [field]: value }), WRONG_FIELDS, field);
    assert.deepEqual(await send("PATCH", `/${nepId}`, { country: "X", [field]: value }), WRONG_FIELDS, field);
  }
  for (const body of [undefined, {}, [], ["name"]]) {
    assert.deepEqual(await send("PATCH", `/${nepId}`, body), WRONG_FIELDS);
  }
  assert.deepEqual(teamQueries.writes, []);
});

test("POST and PATCH apply the same length and logo rules", async () => {
  const badLogo = "Logo must be empty or an https:// address";
  const cases = [
    ["name", "n".repeat(101), "Name must be at most 100 characters"],
    ["shortName", "S".repeat(11), "Short name must be at most 10 characters"],
    ["country", "c".repeat(101), "Country must be at most 100 characters"],
    ["logo", `https://a.example/${"a".repeat(500)}`, "Logo must be at most 500 characters"],
    ["logo", "http://img.example.com/a.png", badLogo],
    ["logo", "javascript:alert(1)", badLogo],
    ["logo", "data:image/png;base64,AAAA", badLogo],
    ["logo", "//img.example.com/a.png", badLogo],
    ["logo", "https:img.example.com/a.png", badLogo],
    ["logo", "https://", badLogo],
    ["logo", "https://a.example:99999999/a.png", badLogo],
    ["logo", 'https://a.example/"onerror="x', badLogo],
    ["logo", "https://a.example/a b.png", badLogo],
    ["logo", null, "logo must be text"],
    ["logo", 5, "logo must be text"],
  ];
  for (const [field, value, message] of cases) {
    const expected = invalid({ [field]: message });
    assert.deepEqual(await send("POST", "", { ...KENYA, [field]: value }), expected);
    assert.deepEqual(await send("PATCH", `/${nepId}`, { [field]: value }), expected);
  }
  assert.equal(teams.length, 3);
  assert.deepEqual([teams[2].name, teams[2].logo, teams[2].updatedAt], ["Nepal", LOGO, old]);

  // The longest allowed values.
  const longest = { name: "n".repeat(100), shortName: "S".repeat(10), country: "c".repeat(100) };
  assert.equal((await send("POST", "", longest))[0], 201);
});

test("duplicate names and short names are refused, ignoring capitals", async () => {
  const path = `/${nepId}`;
  assert.deepEqual(await send("POST", "", { ...KENYA, name: " iNDIA " }), taken("name"));
  assert.deepEqual(await send("PATCH", path, { name: "INDIA" }), taken("name"));
  assert.deepEqual(await send("POST", "", { ...KENYA, shortName: "ind" }), taken("shortName"));
  assert.deepEqual(await send("PATCH", path, { shortName: "ind" }), taken("shortName"));
  assert.equal(teams.length, 3);
  assert.deepEqual([teams[2].name, teams[2].shortName], ["Nepal", "NEP"]);
  assert.deepEqual(logged, []);
});

test("PATCH changes only the fields that were sent", async () => {
  const before = { ...teams[2] };
  assert.deepEqual(await send("PATCH", `/${nepId}`, { country: " Nepal (NPL) " }), [
    200,
    { team: { _id: String(nepId), ...NEPAL, country: "Nepal (NPL)" } },
  ]);
  const { updatedAt, ...after } = teams[2];
  assert.deepEqual({ ...after, updatedAt: old }, { ...before, country: "Nepal (NPL)" });
  assert.ok(updatedAt > old);
  assert.deepEqual(teamQueries.writes, ["findOneAndUpdate"]);
});

test("PATCH can change several fields, keep its own name and remove the logo", async () => {
  const changes = { name: "NEPAL", shortName: "npl", logo: "" };
  const [status, { team }] = await send("PATCH", `/${nepId}`, changes);
  assert.equal(status, 200);
  assert.deepEqual(team, { _id: String(nepId), name: "NEPAL", shortName: "NPL", country: "Nepal", logo: "" });
  assert.equal((await send("PATCH", `/${nepId}`, { shortName: "NPL" }))[0], 200);
});

test("PATCH refuses blank or non-text values", async () => {
  for (const field of ["name", "shortName", "country"]) {
    for (const [value, reason] of [["", "is required"], ["  ", "is required"], [null, "must be text"], [{ $gt: "" }, "must be text"]]) {
      assert.deepEqual(
        await send("PATCH", `/${nepId}`, { [field]: value }),
        invalid({ [field]: `${field} ${reason}` })
      );
    }
  }
  assert.deepEqual(teamQueries.writes, []);
});

test("PATCH never creates a team", async () => {
  assert.deepEqual(await send("PATCH", `/${newId()}`, KENYA), NOT_FOUND);
  assert.equal(teams.length, 3);
});

test("malformed IDs are refused without changing anything", async () => {
  for (const id of ["abc", "twelve-chars", `${nepId}0`]) {
    assert.deepEqual(await send("PATCH", `/${id}`, { name: "X" }), BAD_ID);
    assert.deepEqual(await send("PATCH", `/${id}`, { country: "X" }), BAD_ID);
    assert.deepEqual(await send("DELETE", `/${id}`), BAD_ID);
  }
  assert.deepEqual(teamQueries.writes, []);
});

test("DELETE removes a team that nothing uses", async () => {
  assert.deepEqual(await send("DELETE", `/${nepId}`), [204, null]);
  assert.deepEqual(teams.map((team) => team.name), ["India", "Australia"]);
  assert.deepEqual(await send("DELETE", `/${nepId}`), NOT_FOUND); // already gone
});

test("DELETE refuses a team that a player or match uses", async () => {
  const inUse = (errors) => [
    409,
    { message: "This team is still in use, so it cannot be deleted", errors },
  ];
  const players = "The team still has players";
  const matches = "The team is part of a match";
  assert.deepEqual(await send("DELETE", `/${indId}`), inUse({ players, matches })); // team1
  assert.deepEqual(await send("DELETE", `/${ausId}`), inUse({ matches })); // team2

  otherQueries.push(fakeCollection(Match, [{ _id: newId(), team1: indId, team2: ausId, tossWinner: nepId }]));
  assert.deepEqual(await send("DELETE", `/${nepId}`), inUse({ matches }));

  otherQueries.push(fakeCollection(Match, []));
  assert.deepEqual(await send("DELETE", `/${indId}`), inUse({ players }));

  assert.equal(teams.length, 3);
  assert.deepEqual(teamQueries.writes, []);
});

test("DELETE gives 404 if somebody else deletes the team first", async () => {
  Team.collection.deleteOne = async () => ({ acknowledged: true, deletedCount: 0 });
  assert.deepEqual(await send("DELETE", `/${nepId}`), NOT_FOUND);
});

test("database failures return a safe 500, and a failed check deletes nothing", async () => {
  const fail = async () => {
    throw new Error("Lost shard-00.abc.mongodb.net");
  };
  const FAILED = [500, { message: "Something went wrong. Please try again later." }];
  Player.collection.findOne = fail;
  assert.deepEqual(await send("DELETE", `/${nepId}`), FAILED);
  assert.deepEqual(teamQueries.writes, []);

  Object.assign(Team.collection, { insertOne: fail, findOneAndUpdate: fail });
  assert.deepEqual(await send("POST", "", KENYA), FAILED);
  assert.deepEqual(await send("PATCH", `/${nepId}`, { country: "X" }), FAILED);
  assert.equal(logged.length, 3);
  assert.doesNotMatch(logged.join(), /Lost|mongodb\.net/);
});
