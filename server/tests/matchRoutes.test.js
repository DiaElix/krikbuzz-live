const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const matchRoutes = require("../routes/matchRoutes");
const errorHandler = require("../middleware/errorHandler");
const Match = require("../models/Match");
const Team = require("../models/Team");

const [indId, ausId] = [newId(), newId()];
const date = new Date("2026-01-01T00:00:00Z");
const HIDDEN = { createdAt: date, updatedAt: date, __v: 0, notes: "private" };
const TEAMS = [
  { _id: indId, name: "India", shortName: "IND", country: "India", logo: "", players: [], ...HIDDEN },
  { _id: ausId, name: "Australia", shortName: "AUS", country: "Australia", logo: "", players: [], ...HIDDEN },
];

const makeMatch = (venue, status, day, extra = {}) => ({
  _id: newId(),
  team1: indId,
  team2: ausId,
  format: "T20",
  venue,
  startTime: new Date(`2026-12-${day}T14:00:00Z`),
  status,
  ...extra,
  ...HIDDEN,
});
const PLAYED = {
  tossWinner: ausId,
  tossDecision: "bowl",
  currentInnings: 2,
  result: "India won by 6 runs",
  isSimulated: false,
};
const MATCHES = [
  makeMatch("Later", "upcoming", 28),
  makeMatch("Done", "completed", 10, PLAYED),
  makeMatch("Sooner", "upcoming", 25),
  makeMatch("Now", "live", 24),
  makeMatch("Older", "completed", "05"),
];
const [later, done] = MATCHES;

const app = express();
app.use("/api/matches", matchRoutes);
app.use(errorHandler);

let server;
let matchQueries;
let logged;
const realConsoleError = console.error;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.beforeEach(() => {
  matchQueries = fakeCollection(Match, MATCHES);
  fakeCollection(Team, TEAMS);
  logged = [];
  console.error = (...args) => logged.push(args.join(" "));
});
test.afterEach(() => {
  console.error = realConsoleError;
});
test.after(() => server.close());

const get = async (path, options) => {
  const url = `http://127.0.0.1:${server.address().port}/api/matches${path}`;
  const response = await fetch(url, options);
  return [response.status, await response.json()];
};
// Lists the venues in order, plus the paging details.
const list = async (query) => {
  const [status, { matches, ...paging }] = await get(query);
  assert.equal(status, 200);
  return [matches.map((match) => match.venue), paging];
};

const INDIA = { _id: String(indId), name: "India", shortName: "IND", logo: "" };
const AUSTRALIA = { _id: String(ausId), name: "Australia", shortName: "AUS", logo: "" };
const FIXTURE = { team1: INDIA, team2: AUSTRALIA, format: "T20" };

test("GET /api/matches/:id returns only public fields, with team details", async () => {
  const match = {
    ...FIXTURE,
    ...PLAYED,
    _id: String(done._id),
    venue: "Done",
    startTime: "2026-12-10T14:00:00.000Z",
    status: "completed",
    tossWinner: String(ausId),
  };
  assert.deepEqual(await get(`/${done._id}`), [200, { match }]);
});

test("GET /api/matches/:id fills in defaults for older records", async () => {
  const match = {
    ...FIXTURE,
    _id: String(later._id),
    venue: "Later",
    startTime: "2026-12-28T14:00:00.000Z",
    status: "upcoming",
    tossWinner: null,
    tossDecision: null,
    currentInnings: 0,
    result: "",
    isSimulated: true,
  };
  assert.deepEqual(await get(`/${later._id}`), [200, { match }]);
  // The list uses the same format.
  const [, { matches }] = await get("?status=upcoming");
  assert.deepEqual(matches[1], match);
});

test("GET /api/matches/:id shows null for a team that was deleted", async () => {
  fakeCollection(Team, [TEAMS[0]]);
  const [status, { match }] = await get(`/${done._id}`);
  assert.equal(status, 200);
  assert.deepEqual([match.team1, match.team2], [INDIA, null]);
});

test("GET /api/matches/:id rejects malformed IDs without a query", async () => {
  for (const id of ["abc", "twelve-chars", `${done._id}0`, "z".repeat(24), "%24ne"]) {
    assert.deepEqual(
      await get(`/${id}`),
      [400, { message: "Invalid ID", errors: { _id: "Invalid ID" } }],
      id
    );
  }
  assert.equal(matchQueries.length, 0);
});

test("GET /api/matches/:id returns 404 for an unknown match", async () => {
  assert.deepEqual(await get(`/${newId()}`), [404, { message: "Match not found" }]);
  assert.deepEqual(logged, []);
});

test("GET /api/matches lists every match, newest first", async () => {
  assert.deepEqual(await list(""), [
    ["Later", "Sooner", "Now", "Done", "Older"],
    { page: 1, limit: 20, total: 5 },
  ]);
});

test("GET /api/matches filters by status, with the soonest upcoming first", async () => {
  const paging = { page: 1, limit: 20 };
  assert.deepEqual(await list("?status=upcoming"), [["Sooner", "Later"], { ...paging, total: 2 }]);
  assert.deepEqual(await list("?status=live"), [["Now"], { ...paging, total: 1 }]);
  assert.deepEqual(await list("?status=completed"), [["Done", "Older"], { ...paging, total: 2 }]);
});

// Matches with every combination of the two fields. "Old" was saved before they existed.
const makeFlagged = () => [
  makeMatch("Demo live", "live", 20, { isSimulated: true, isDemo: true }),
  makeMatch("Demo done", "completed", 19, { isSimulated: true, isDemo: true }),
  makeMatch("Admin", "upcoming", 18, { isSimulated: true, isDemo: false }),
  makeMatch("Real", "live", 17, { isSimulated: false, isDemo: false }),
  makeMatch("Old", "completed", 16),
];

test("GET /api/matches filters by isSimulated and isDemo", async () => {
  const flagged = makeFlagged();
  assert.ok(!("isSimulated" in flagged[4]) && !("isDemo" in flagged[4]));
  fakeCollection(Match, flagged);
  const cases = {
    "": ["Demo live", "Demo done", "Admin", "Real", "Old"],
    "?isSimulated=true": ["Demo live", "Demo done", "Admin", "Old"],
    "?isSimulated=false": ["Real"],
    "?isDemo=true": ["Demo live", "Demo done"],
    "?isDemo=false": ["Admin", "Real", "Old"],
    "?isSimulated=true&isDemo=true": ["Demo live", "Demo done"],
    "?isSimulated=true&isDemo=false": ["Admin", "Old"],
    "?isSimulated=false&isDemo=false": ["Real"],
    "?isSimulated=false&isDemo=true": [],
    "?isDemo=true&status=live": ["Demo live"],
    "?isSimulated=true&status=completed": ["Demo done", "Old"],
    "?isDemo=false&status=upcoming": ["Admin"],
  };
  for (const [query, venues] of Object.entries(cases)) {
    const paging = { page: 1, limit: 20, total: venues.length };
    assert.deepEqual(await list(query), [venues, paging], query);
  }
  assert.deepEqual(await list("?isDemo=false&limit=2&page=2"), [
    ["Old"],
    { page: 2, limit: 2, total: 3 },
  ]);
});

test("isSimulated finds matches by the value that is shown, and isDemo is not shown", async () => {
  fakeCollection(Match, makeFlagged());
  for (const value of [true, false]) {
    const [, { matches }] = await get(`?isSimulated=${value}`);
    assert.ok(matches.length > 0);
    for (const match of matches) {
      assert.equal(match.isSimulated, value, match.venue);
      assert.ok(!("isDemo" in match));
    }
  }
});

test("GET /api/matches returns one page at a time", async () => {
  const paging = { limit: 2, total: 5 };
  assert.deepEqual(await list("?limit=2"), [["Later", "Sooner"], { ...paging, page: 1 }]);
  assert.deepEqual(await list("?limit=2&page=2"), [["Now", "Done"], { ...paging, page: 2 }]);
  assert.deepEqual(await list("?limit=2&page=3"), [["Older"], { ...paging, page: 3 }]);
  assert.deepEqual(await list("?limit=2&page=4"), [[], { ...paging, page: 4 }]);
  assert.deepEqual(await list("?status=completed&limit=1&page=2"), [
    ["Older"],
    { page: 2, limit: 1, total: 2 },
  ]);
  assert.equal((await list("?limit=100"))[1].limit, 100);
});

test("pages stay in a fixed order when start times are equal", async () => {
  const tied = ["A", "B", "C", "D"].map((venue) => makeMatch(venue, "upcoming", 25));
  const byId = [...tied].sort((a, b) => (String(a._id) < String(b._id) ? -1 : 1));
  fakeCollection(Match, [...byId].reverse()); // stored in the opposite order
  const pages = [];
  for (const page of [1, 2, 3, 4]) {
    pages.push(...(await list(`?status=upcoming&limit=1&page=${page}`))[0]);
  }
  assert.deepEqual(pages, byId.map((match) => match.venue));
});

test("GET /api/matches gives an empty list when there are no matches", async () => {
  fakeCollection(Match, []);
  assert.deepEqual(await list(""), [[], { page: 1, limit: 20, total: 0 }]);
});

test("GET /api/matches rejects bad queries without a database query", async () => {
  const status = "status must be one of: upcoming, live, completed";
  const page = "page must be a whole number from 1 to 10000";
  const limit = "limit must be a whole number from 1 to 100";
  const cases = [
    ["?status=finished", { status }],
    ["?status=", { status }],
    ["?status=LIVE", { status }],
    ["?status=live&status=completed", { status }],
    ["?page=0", { page }],
    ["?page=-1", { page }],
    ["?page=1.5", { page }],
    ["?page=1e3", { page }],
    ["?page=", { page }],
    ["?page=10001", { page }],
    [`?page=${"9".repeat(400)}`, { page }],
    ["?page=1&page=2", { page }],
    ["?limit=0", { limit }],
    ["?limit=101", { limit }],
    ["?limit=ten", { limit }],
    ["?limit=1&limit=2", { limit }],
    ["?limit=5&limit=5", { limit }],
    ["?status=x&page=x&limit=x", { status, page, limit }],
  ];
  for (const field of ["isSimulated", "isDemo"]) {
    const errors = { [field]: `${field} must be true or false` };
    const values = ["", "TRUE", "False", "1", "0", "yes", "null", "%20true", "constructor"];
    for (const value of values) cases.push([`?${field}=${value}`, errors]);
    cases.push([`?${field}=true&${field}=true`, errors]);
    cases.push([`?${field}=true&${field}=false`, errors]);
    cases.push([`?${field}=x&status=x&page=0`, { status, ...errors, page }]);
  }
  for (const [query, errors] of cases) {
    assert.deepEqual(await get(query), [400, { message: "Validation failed", errors }], query);
  }
  assert.equal(matchQueries.length, 0);

  // Written as an operator, the name is not "status", so it has no effect.
  assert.equal((await list("?status[$ne]=live"))[1].total, 5);
  assert.equal((await list("?isDemo[$ne]=true&isSimulated[$ne]=true"))[1].total, 5);
});

test("reading matches needs no login, but changing them does", async () => {
  const headers = { authorization: "Bearer not-a-token" };
  assert.equal((await get("", { headers }))[0], 200);
  assert.equal((await get(`/${done._id}`, { headers }))[0], 200);

  const { port } = server.address();
  for (const [method, path] of [["POST", ""], ["PATCH", `/${done._id}`], ["DELETE", `/${done._id}`]]) {
    const response = await fetch(`http://127.0.0.1:${port}/api/matches${path}`, { method });
    assert.equal(response.status, 401, method);
  }
});

test("database failures return a safe 500", async () => {
  const fail = async () => {
    throw new Error("Lost shard-00.abc.mongodb.net");
  };
  Match.collection.find = () => ({ toArray: fail });
  Match.collection.findOne = fail;
  for (const path of ["", `/${done._id}`]) {
    assert.deepEqual(await get(path), [
      500,
      { message: "Something went wrong. Please try again later." },
    ]);
  }
  assert.equal(logged.length, 2);
  assert.doesNotMatch(logged.join(), /Lost|mongodb\.net/);
});
