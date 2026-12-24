const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const { fakeTransactions } = fakeCollection;
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");
const mongoose = require("mongoose");
const matchRoutes = require("../routes/matchRoutes");
const teamRoutes = require("../routes/teamRoutes");
const errorHandler = require("../middleware/errorHandler");
const { createToken } = require("../utils/token");
const { inTransaction } = require("../utils/transaction");
const User = require("../models/User");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");

const [adminId, userId, indId, ausId, nepId] = Array.from({ length: 5 }, newId);
const [soonId, oldId, liveId, doneId] = Array.from({ length: 4 }, newId);
const ADMIN = createToken(adminId);
const old = new Date("2026-01-01T00:00:00Z");
const NEW_MATCH = {
  team1: String(indId),
  team2: String(nepId),
  format: "ODI",
  venue: "Eden Gardens",
  startTime: "2099-01-15T14:00:00+05:30",
};
const summary = (_id, name, shortName) => ({ _id: String(_id), name, shortName, logo: "" });
const INDIA = summary(indId, "India", "IND");
const AUSTRALIA = summary(ausId, "Australia", "AUS");
const NEPAL = summary(nepId, "Nepal", "NEP");
const NOT_STARTED = {
  status: "upcoming",
  tossWinner: null,
  tossDecision: null,
  currentInnings: 0,
  result: "",
  isSimulated: true,
};

const app = express();
app.use(express.json());
app.use("/api/matches", matchRoutes);
app.use("/api/teams", teamRoutes);
app.use(errorHandler);

let server;
let teams;
let matches;
let teamQueries;
let matchQueries;
let scoringQueries;
let otherQueries;
let transactions;
let logged;
const realConsoleError = console.error;
test.before(async () => {
  server = app.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
});
test.beforeEach(() => {
  const saved = { createdAt: old, updatedAt: old, __v: 0 };
  teams = [
    { ...INDIA, _id: indId, country: "India", ...saved },
    { ...AUSTRALIA, _id: ausId, country: "Australia", ...saved },
    { ...NEPAL, _id: nepId, country: "Nepal", ...saved },
  ];
  // All of these have start times in the past, which must not matter.
  const played = { team1: indId, team2: ausId, format: "T20", venue: "MCG", startTime: old };
  matches = [
    { _id: soonId, ...played, ...NOT_STARTED, ...saved },
    { _id: oldId, ...played, ...saved }, // saved before "status" existed
    { _id: liveId, ...played, ...NOT_STARTED, status: "live", ...saved },
    { _id: doneId, ...played, ...NOT_STARTED, status: "completed", ...saved },
  ];
  transactions = fakeTransactions();
  teamQueries = fakeCollection(Team, teams);
  matchQueries = fakeCollection(Match, matches);
  scoringQueries = [Innings, Delivery, Commentary].map((Model) => fakeCollection(Model, []));
  otherQueries = [
    fakeCollection(User, [{ _id: adminId, role: "admin" }, { _id: userId, role: "user" }]),
    fakeCollection(Player, []),
  ];
  logged = [];
  console.error = (...args) => logged.push(args.join(" "));
});
test.afterEach(() => {
  console.error = realConsoleError;
  // Whatever happened, the endpoints never write scoring data, users or players.
  for (const { writes } of [...scoringQueries, ...otherQueries]) assert.deepEqual(writes, []);
  // And no transaction or session may be left open.
  for (const session of transactions.sessions) {
    assert.deepEqual([session.hasEnded, session.inTransaction(), session.fake], [true, false, null]);
  }
});
test.after(() => server.close());

const send = async (method, path, body, token = ADMIN) => {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return [response.status, text ? JSON.parse(text) : null];
};
const create = (body) => send("POST", "/matches", body);
const invalid = (errors) => [400, { message: "Validation failed", errors }];
const WRONG_FIELDS = [
  400,
  { message: "Send only these fields: team1, team2, format, venue, startTime" },
];
const NOT_FOUND = [404, { message: "Match not found" }];
const NOT_UPCOMING = [409, { message: "Only upcoming matches can be changed or deleted" }];
const FAILED = [500, { message: "Something went wrong. Please try again later." }];

const copy = (docs) => docs.map((doc) => ({ ...doc }));
const versions = () => teams.map((team) => team.__v);
const databaseError = (code, ...errorLabels) =>
  new mongoose.mongo.MongoServerError({ message: "Lost shard-00.abc.mongodb.net", code, errorLabels });

// Runs "action" once, straight after the next use of a collection operation.
const afterNext = (Model, operation, action) => {
  const real = Model.collection[operation];
  Model.collection[operation] = async (...args) => {
    Model.collection[operation] = real;
    const result = await real(...args);
    await action();
    return result;
  };
};

// Every step so far must have used the one session.
const assertOneSession = () => {
  assert.equal(transactions.sessions.length, 1);
  const used = [teamQueries, matchQueries, ...scoringQueries].flatMap((q) => q.sessions);
  assert.ok(used.length > 0);
  assert.ok(used.every((session) => session === transactions.sessions[0]));
};

// ---- Creating ----

test("POST creates an upcoming match and returns its public fields", async () => {
  const [status, { match }] = await create(NEW_MATCH);
  assert.equal(status, 201);
  const { _id, ...fields } = match;
  assert.match(_id, /^[0-9a-f]{24}$/);
  assert.deepEqual(fields, {
    ...NEW_MATCH,
    ...NOT_STARTED,
    team1: INDIA,
    team2: NEPAL,
    startTime: "2099-01-15T08:30:00.000Z",
  });
  assert.equal(matches.length, 5);
  assert.equal(String(matches[4]._id), _id);
  assert.deepEqual(versions(), [1, 0, 1]); // both teams were claimed
  assert.deepEqual([...transactions], ["start", "commit", "end"]);
  assertOneSession();

  // Two matches may be the same, because rematches happen.
  assert.equal((await create(NEW_MATCH))[0], 201);
});

test("POST needs every editable field", async () => {
  const fields = Object.keys(NEW_MATCH);
  const required = Object.fromEntries(fields.map((field) => [field, `${field} is required`]));
  assert.deepEqual(await create(undefined), invalid(required));
  for (const field of fields) {
    for (const [value, reason] of [[undefined, "is required"], [null, "is required"], ["  ", "is required"], [5, "must be text"], [{ $gt: "" }, "must be text"]]) {
      assert.deepEqual(
        await create({ ...NEW_MATCH, [field]: value }),
        invalid({ [field]: `${field} ${reason}` })
      );
    }
  }
  assert.deepEqual([...transactions], []);
});

// Each bad value, and the message it must get from both POST and PATCH.
const NOT_REAL = "startTime must be a real date and time with a time zone";
const BAD_VALUES = [
  ["team1", "abc", "team1 must be a valid ID"],
  ["team2", "twelve-chars", "team2 must be a valid ID"],
  ["team2", ` ${nepId}`, "team2 must be a valid ID"],
  ["format", "T10", "Format must be T20, ODI or Test"],
  ["format", "t20", "Format must be T20, ODI or Test"],
  ["venue", "v".repeat(151), "Venue must be at most 150 characters"],
  ["startTime", "2020-01-01T10:00:00Z", "startTime must be in the future"],
  ["startTime", "2099-02-30T10:00:00Z", NOT_REAL],
  ["startTime", "2099-13-01T10:00:00Z", NOT_REAL],
  ["startTime", "2099-01-01T25:00:00Z", NOT_REAL],
  ["startTime", "2099-01-01T10:00:00", NOT_REAL], // no time zone
  ["startTime", "2099-01-01T10:00:00+0530", NOT_REAL],
  ["startTime", "2099-01-01T10:00:00+5:30", NOT_REAL],
  ["startTime", "2099-01-01T10:00:00+05:60", NOT_REAL],
  ["startTime", "2099-01-01T10:00:00+24:00", NOT_REAL],
  ["startTime", "2099-01-01T10:00:00+99:99", NOT_REAL],
  ["startTime", "2099-01-01T10:00:00z", NOT_REAL],
  ["startTime", "2099-01-01T10:00:00 IST", NOT_REAL],
  ["startTime", "2099-01-01", NOT_REAL],
  ["startTime", "4070908800000", NOT_REAL],
  ["startTime", "Jan 1 2099 10:00 GMT", NOT_REAL],
];

test("POST refuses bad values without repeating them", async () => {
  const before = copy(teams);
  for (const [field, value, message] of BAD_VALUES) {
    assert.deepEqual(await create({ ...NEW_MATCH, [field]: value }), invalid({ [field]: message }), value);
  }
  assert.equal(matches.length, 4);
  assert.deepEqual(teams, before);

});

test("startTime is stored as the same moment, whatever its time zone", async () => {
  const cases = {
    "2096-02-29T10:00Z": "2096-02-29T10:00:00.000Z", // a real leap day
    "2099-01-01T10:00:00.5-03:30": "2099-01-01T13:30:00.500Z",
    "2099-01-01T10:00:00+05:45": "2099-01-01T04:15:00.000Z", // Nepal
    "2099-01-01T10:00:00+14:00": "2098-12-31T20:00:00.000Z", // the day before in UTC
    "2099-12-31T20:00:00-12:00": "2100-01-01T08:00:00.000Z", // the next year in UTC
    "2099-01-01T10:00:00-00:00": "2099-01-01T10:00:00.000Z",
    "9999-12-31T23:59:59Z": "9999-12-31T23:59:59.000Z", // there is no upper limit
  };
  for (const [startTime, expected] of Object.entries(cases)) {
    const [status, { match }] = await create({ ...NEW_MATCH, startTime });
    assert.deepEqual([status, match.startTime], [201, expected], startTime);
    assert.equal((await update(soonId, { startTime }))[1].match.startTime, expected, startTime);
  }
});

test("a time zone decides whether startTime is in the future", async () => {
  // The same clock time, two hours from now in UTC, is already past at +14:00.
  const clock = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString().slice(0, 19);
  assert.equal((await create({ ...NEW_MATCH, startTime: `${clock}Z` }))[0], 201);
  assert.deepEqual(
    await create({ ...NEW_MATCH, startTime: `${clock}+14:00` }),
    invalid({ startTime: "startTime must be in the future" })
  );
});

const SIMULATOR_FIELDS = {
  status: "live",
  tossWinner: String(indId),
  tossDecision: "bat",
  currentInnings: 1,
  result: "India won",
  isSimulated: false,
};
const UNKNOWN_FIELDS = { _id: String(newId()), createdAt: "2000-01-01", venu: "x", __v: 5, $set: {} };

test("POST refuses simulator and unknown fields", async () => {
  for (const [field, value] of Object.entries(SIMULATOR_FIELDS)) {
    assert.deepEqual(
      await create({ ...NEW_MATCH, [field]: value }),
      invalid({ [field]: `${field} is set by the match simulator` })
    );
  }
  for (const [field, value] of Object.entries(UNKNOWN_FIELDS)) {
    assert.deepEqual(await create({ ...NEW_MATCH, [field]: value }), WRONG_FIELDS, field);
  }
  assert.deepEqual([...transactions], []);
});

test("POST refuses a team playing itself, and undoes the claim", async () => {
  assert.deepEqual(
    await create({ ...NEW_MATCH, team2: NEW_MATCH.team1 }),
    invalid({ team2: "A team cannot play against itself" })
  );
  assert.equal(matches.length, 4);
  assert.deepEqual(versions(), [0, 0, 0]);
  assert.deepEqual([...transactions], ["start", "abort", "end"]);
});

test("POST names each missing team and saves nothing", async () => {
  const [a, b] = [String(newId()), String(newId())];
  const missing = "Team not found";
  assert.deepEqual(await create({ ...NEW_MATCH, team1: a }), invalid({ team1: missing }));
  assert.deepEqual(await create({ ...NEW_MATCH, team2: b }), invalid({ team2: missing }));
  assert.deepEqual(
    await create({ ...NEW_MATCH, team1: a, team2: b }),
    invalid({ team1: missing, team2: missing })
  );
  assert.equal(matches.length, 4);
  assert.deepEqual(versions(), [0, 0, 0]); // the team that does exist was put back
  assert.deepEqual([...transactions.splice(0, 3)], ["start", "abort", "end"]);
});

test("POST tries again after a temporary error, and saves only one match", async () => {
  afterNext(Match, "insertOne", () => {
    throw databaseError(112, "TransientTransactionError");
  });
  assert.equal((await create(NEW_MATCH))[0], 201);
  assert.deepEqual([...transactions], ["start", "abort", "start", "commit", "end"]);
  assert.equal(matches.length, 5);
  assert.deepEqual(versions(), [1, 0, 1]);
});

test("POST undoes everything if saving fails", async () => {
  const before = copy(teams);
  afterNext(Match, "insertOne", () => {
    throw databaseError(91);
  });
  assert.deepEqual(await create(NEW_MATCH), FAILED);
  transactions.failCommits.push(databaseError(91));
  assert.deepEqual(await create(NEW_MATCH), FAILED);
  assert.equal(matches.length, 4);
  assert.deepEqual(teams, before);
  assert.equal(logged.length, 2);
  assert.doesNotMatch(logged.join(), /Lost|mongodb\.net/);
});

test("a match and the deletion of its team cannot both succeed", async () => {
  // The match is saved after the delete has made its checks.
  let created;
  afterNext(Match, "findOne", async () => {
    created = await create(NEW_MATCH);
  });
  const [status, { errors }] = await send("DELETE", `/teams/${nepId}`);
  assert.deepEqual([created[0], status], [201, 409]);
  assert.deepEqual(errors, { matches: "The team is part of a match" });
  assert.deepEqual([teams.length, matches.length], [3, 5]);
  matches.pop();

  // The match is created while the delete is still being saved.
  let creating;
  afterNext(Team, "deleteOne", async () => {
    const claimed = new Promise((resolve) => {
      const real = Team.collection.updateOne;
      Team.collection.updateOne = async (...args) => {
        Team.collection.updateOne = real;
        // India is claimed first. Nepal is next, and that meets the delete.
        const result = await real(...args);
        setImmediate(resolve);
        return result;
      };
    });
    creating = create(NEW_MATCH);
    await claimed;
  });
  assert.equal((await send("DELETE", `/teams/${nepId}`))[0], 204);
  assert.deepEqual(await creating, invalid({ team2: "Team not found" }));
  assert.deepEqual([teams.length, matches.length], [2, 4]);
});

// ---- Updating ----

const update = (id, body) => send("PATCH", `/matches/${id}`, body);
const stored = (id) => matches.find((match) => match._id === id);

test("PATCH changes only what was sent, and claims both teams", async () => {
  const before = { ...stored(soonId) };
  const [status, { match }] = await update(soonId, { venue: " Lord's " });
  assert.equal(status, 200);
  assert.deepEqual(match, {
    _id: String(soonId),
    ...NOT_STARTED,
    team1: INDIA,
    team2: AUSTRALIA,
    format: "T20",
    venue: "Lord's",
    startTime: old.toISOString(), // in the past, but it was not sent
  });
  const { updatedAt, ...after } = stored(soonId);
  assert.deepEqual({ ...after, updatedAt: old }, { ...before, venue: "Lord's" });
  assert.ok(updatedAt > old);
  assert.deepEqual(versions(), [1, 1, 0]); // though neither team was changed
  assert.deepEqual([...transactions], ["start", "commit", "end"]);
  assertOneSession();
});

test("PATCH can change every editable field", async () => {
  const { team1, ...others } = NEW_MATCH;
  const [status, { match }] = await update(soonId, others);
  assert.equal(status, 200);
  assert.deepEqual(
    [match.team1, match.team2, match.format, match.venue, match.startTime],
    [INDIA, NEPAL, "ODI", "Eden Gardens", "2099-01-15T08:30:00.000Z"]
  );
  // The final teams were claimed: the unchanged one and the new one.
  assert.deepEqual(versions(), [1, 0, 1]);

  // Swapping the two teams is allowed.
  assert.equal((await update(soonId, { team1: String(nepId), team2: String(indId) }))[0], 200);
});

test("PATCH refuses bad, simulator and unknown fields, and an empty update", async () => {
  const before = copy(matches);
  for (const [field, value, message] of BAD_VALUES) {
    assert.deepEqual(await update(soonId, { [field]: value }), invalid({ [field]: message }), value);
  }
  for (const field of Object.keys(NEW_MATCH)) {
    assert.deepEqual(await update(soonId, { [field]: null }), invalid({ [field]: `${field} must be text` }));
  }
  assert.deepEqual(await update(soonId, { venue: "  " }), invalid({ venue: "venue is required" }));
  for (const [field, value] of Object.entries(SIMULATOR_FIELDS)) {
    assert.deepEqual(
      await update(soonId, { venue: "X", [field]: value }),
      invalid({ [field]: `${field} is set by the match simulator` })
    );
  }
  for (const [field, value] of Object.entries(UNKNOWN_FIELDS)) {
    assert.deepEqual(await update(soonId, { venue: "X", [field]: value }), WRONG_FIELDS, field);
  }
  for (const body of [undefined, {}, [], ["venue"]]) {
    assert.deepEqual(await update(soonId, body), WRONG_FIELDS);
  }
  assert.deepEqual(matches, before);
  assert.deepEqual(versions(), [0, 0, 0]);
});

test("PATCH refuses equal teams, even if only one was sent", async () => {
  const itself = invalid({ team2: "A team cannot play against itself" });
  assert.deepEqual(await update(soonId, { team1: String(ausId) }), itself);
  assert.deepEqual(await update(soonId, { team2: String(indId) }), itself);
  assert.deepEqual(versions(), [0, 0, 0]);
});

test("PATCH refuses a missing team, whether or not it was sent", async () => {
  const missing = "Team not found";
  const before = copy(matches);
  assert.deepEqual(await update(soonId, { team1: String(newId()) }), invalid({ team1: missing }));

  teams.splice(1, 1); // Australia is gone, for example after an edit in Atlas
  assert.deepEqual(await update(soonId, { venue: "X" }), invalid({ team2: missing }));
  assert.deepEqual(matches, before);
  assert.deepEqual(versions(), [0, 0]);

  // Choosing another team repairs the match.
  assert.equal((await update(soonId, { team2: String(nepId) }))[0], 200);
});

test("only upcoming matches can be changed, including older ones without a status", async () => {
  const before = [stored(liveId), stored(doneId)].map((match) => ({ ...match }));
  assert.deepEqual(await update(liveId, { venue: "X" }), NOT_UPCOMING);
  assert.deepEqual(await update(doneId, { venue: "X" }), NOT_UPCOMING);
  assert.deepEqual([stored(liveId), stored(doneId)], before);
  assert.deepEqual([...transactions], ["start", "abort", "end", "start", "abort", "end"]);

  const [status, { match }] = await update(oldId, { venue: "X" });
  assert.deepEqual([status, match.status, match.venue], [200, "upcoming", "X"]);
});

// What the simulator will do when a match starts. It does not exist yet.
const goLive = () =>
  Match.collection.updateOne({ _id: soonId }, { $set: { status: "live" } }, {});

test("PATCH notices a match that goes live meanwhile", async () => {
  afterNext(Match, "findOne", goLive);
  assert.deepEqual(await update(soonId, { venue: "X" }), NOT_UPCOMING);
  assert.deepEqual([stored(soonId).venue, stored(soonId).status], ["MCG", "live"]);
  assert.deepEqual([...transactions], ["start", "abort", "start", "abort", "end"]);
  assert.deepEqual(versions(), [0, 0, 0]);
});

test("two PATCH requests cannot give a match the same team twice", async () => {
  let second;
  afterNext(Match, "findOne", async () => {
    second = await update(soonId, { team2: String(nepId) });
  });
  assert.deepEqual(
    await update(soonId, { team1: String(nepId) }),
    invalid({ team2: "A team cannot play against itself" })
  );
  assert.equal(second[0], 200);
  assert.deepEqual([stored(soonId).team1, stored(soonId).team2].map(String), [INDIA._id, NEPAL._id]);
});

test("PATCH undoes everything if saving fails", async () => {
  const before = [copy(teams), copy(matches)];
  afterNext(Match, "updateOne", () => {
    throw databaseError(91);
  });
  assert.deepEqual(await update(soonId, { team2: String(nepId) }), FAILED);
  transactions.failCommits.push(databaseError(91));
  assert.deepEqual(await update(soonId, { team2: String(nepId) }), FAILED);
  assert.deepEqual([teams, matches], before);
});

// ---- Deleting ----

const remove = (id) => send("DELETE", `/matches/${id}`);
const HAS_SCORES = [409, { message: "This match has scoring data, so it cannot be deleted" }];

test("DELETE removes one upcoming match and nothing else", async () => {
  const before = copy(teams);
  assert.deepEqual(await remove(soonId), [204, null]);
  assert.deepEqual(matches.map((match) => match._id), [oldId, liveId, doneId]);
  assert.deepEqual(teams, before);
  assert.deepEqual([...transactions], ["start", "commit", "end"]);
  assertOneSession();
  for (const queries of scoringQueries) assert.equal(queries.length, 1); // all were checked

  assert.deepEqual(await remove(soonId), NOT_FOUND); // already gone
  assert.deepEqual(await remove(oldId), [204, null]); // saved before "status" existed
});

test("DELETE refuses live and completed matches", async () => {
  assert.deepEqual(await remove(liveId), NOT_UPCOMING);
  assert.deepEqual(await remove(doneId), NOT_UPCOMING);
  assert.equal(matches.length, 4);
  assert.deepEqual(matchQueries.writes, []);
});

test("DELETE refuses a match with an innings, a delivery or commentary", async () => {
  for (const Model of [Innings, Delivery, Commentary]) {
    const docs = [{ _id: newId(), match: soonId }];
    scoringQueries.push(fakeCollection(Model, docs));
    assert.deepEqual(await remove(soonId), HAS_SCORES, Model.modelName);
    assert.equal(docs.length, 1);

    // Another match's data does not matter.
    docs[0].match = liveId;
    assert.deepEqual(await remove(oldId), [204, null]);
    matches.push({ _id: oldId, team1: indId, team2: ausId });
    scoringQueries.push(fakeCollection(Model, []));
  }
  assert.equal(matches.length, 4);
});

// SIMULATED: stands in for the match simulator, which does not exist yet. It adds an
// innings and follows the rule written above deleteMatch, by also writing to the
// match. This shows how DELETE reacts to such a transaction. It cannot show that the
// real simulator will follow the rule; that needs its own test when it is built.
const pretendSimulator = async (changes) => {
  let found;
  await inTransaction(async (session) => {
    const { matchedCount } = await Match.collection.updateOne({ _id: soonId }, changes, { session });
    found = matchedCount === 1;
    if (found) await Innings.collection.insertOne({ _id: newId(), match: soonId }, { session });
  });
  return found;
};

test("simulated: DELETE notices scoring data added after its checks", async () => {
  const cases = [
    [{ $set: { status: "live" } }, NOT_UPCOMING],
    [{ $inc: { __v: 1 } }, HAS_SCORES], // any write to the match is enough
  ];
  for (const [changes, expected] of cases) {
    const innings = [];
    fakeCollection(Innings, innings);
    stored(soonId).status = "upcoming";
    transactions.length = 0;

    // Commentary is checked last, so at this point DELETE has found nothing.
    afterNext(Commentary, "findOne", () => pretendSimulator(changes));
    assert.deepEqual(await remove(soonId), expected);
    assert.deepEqual([...transactions], [
      "start", // DELETE makes its checks
      ...["start", "commit", "end"], // the pretend simulator
      "abort", // DELETE meets the change
      ...["start", "abort", "end"], // it tries again, and refuses
    ]);
    assert.deepEqual([matches.length, innings.length], [4, 1]);
  }
});

test("simulated: scoring data cannot be added while the match is being deleted", async () => {
  const innings = [];
  fakeCollection(Innings, innings);
  let simulating;
  afterNext(Match, "deleteOne", async () => {
    simulating = pretendSimulator({ $set: { status: "live" } });
    await new Promise((resolve) => setImmediate(resolve)); // it meets the delete here
  });
  assert.deepEqual(await remove(soonId), [204, null]);
  assert.equal(await simulating, false); // it tried again and the match was gone
  assert.deepEqual([matches.length, innings.length], [3, 0]);
  assert.ok(transactions.includes("abort"));
});

test("a PATCH and a DELETE at once cannot both work on the old match", async () => {
  let removed;
  afterNext(Match, "findOne", async () => {
    removed = await remove(soonId);
  });
  assert.deepEqual(await update(soonId, { venue: "X" }), NOT_FOUND);
  assert.deepEqual(removed, [204, null]);
  assert.equal(matches.length, 3);
});

test("DELETE tries again after a temporary error, and undoes a failed one", async () => {
  const before = copy(matches);
  afterNext(Match, "deleteOne", () => {
    throw databaseError(91);
  });
  assert.deepEqual(await remove(soonId), FAILED);
  assert.deepEqual(transactions.splice(0), ["start", "abort", "end"]);
  transactions.failCommits.push(databaseError(91));
  assert.deepEqual(await remove(soonId), FAILED);
  assert.deepEqual(matches, before);
  transactions.length = 0;

  transactions.failCommits.push(databaseError(112, "TransientTransactionError"));
  assert.deepEqual(await remove(soonId), [204, null]);
  assert.deepEqual([...transactions], ["start", "commit", "start", "commit", "end"]);
});

// ---- All three ----

test("GET shows each change straight away, and uses no transaction", async () => {
  const get = (path) => send("GET", `/matches${path}`, undefined, null);
  const check = async (match) => {
    teamQueries.sessions.length = matchQueries.sessions.length = 0;
    assert.deepEqual(await get(`/${match._id}`), [200, { match }]);
    const [, { matches: listed }] = await get("");
    assert.deepEqual(listed.find(({ _id }) => _id === match._id), match);
    const used = [...teamQueries.sessions, ...matchQueries.sessions];
    assert.ok(used.length > 0);
    assert.ok(used.every((session) => session === undefined));
  };

  const [, { match: created }] = await create(NEW_MATCH);
  await check(created);
  const [, { match: updated }] = await update(created._id, { venue: "Lord's", team1: String(ausId) });
  assert.deepEqual(updated, { ...created, venue: "Lord's", team1: AUSTRALIA });
  await check(updated);

  assert.equal((await remove(created._id))[0], 204);
  assert.deepEqual(await get(`/${created._id}`), NOT_FOUND);
  assert.equal((await get(""))[1].total, 4);
});

// Checks the pretend database itself, because the other tests rely on this rule.
test("the pretend database refuses overlapping steps in one transaction", async () => {
  const claim = (session) =>
    Team.updateOne({ _id: nepId }, { $inc: { __v: 1 } }, { session, timestamps: false });
  await assert.rejects(
    inTransaction((session) => Promise.all([claim(session), Match.findById(soonId).session(session)])),
    /one at a time/
  );
  await assert.rejects(
    inTransaction(async (session) => {
      claim(session).exec(); // not awaited
      await null;
    }),
    /before every step had finished/
  );
  assert.deepEqual(versions(), [0, 0, 0]); // both were undone

  // Steps in two different transactions may overlap.
  const read = (id) => inTransaction((session) => Match.findById(id).session(session));
  assert.deepEqual((await Promise.all([read(soonId), read(liveId)])).map(({ _id }) => _id), [soonId, liveId]);
});

test("only admins can create, change or delete matches", async () => {
  const PLEASE_LOG_IN = [401, { message: "Please log in" }];
  const refused = [
    [null, PLEASE_LOG_IN],
    ["not-a-token", PLEASE_LOG_IN],
    [createToken(newId()), PLEASE_LOG_IN], // deleted account
    [createToken(userId), [403, { message: "Administrators only" }]],
  ];
  for (const [token, expected] of refused) {
    assert.deepEqual(await send("POST", "/matches", NEW_MATCH, token), expected);
    assert.deepEqual(await send("PATCH", `/matches/${soonId}`, { venue: "X" }, token), expected);
    assert.deepEqual(await send("DELETE", `/matches/${soonId}`, undefined, token), expected);
    // Permission comes first, so bad input gives the same answer.
    assert.deepEqual(await send("POST", "/matches", {}, token), expected);
    assert.deepEqual(await send("PATCH", "/matches/bad-id", {}, token), expected);
  }
  assert.deepEqual([...transactions], []);
  assert.equal(matchQueries.length, 0);
});

test("unknown matches give 404 and malformed IDs give 400, without a second try", async () => {
  const BAD_ID = [400, { message: "Invalid ID", errors: { _id: "Invalid ID" } }];
  for (const [id, expected] of [[newId(), NOT_FOUND], ["abc", BAD_ID], ["twelve-chars", BAD_ID]]) {
    assert.deepEqual(await update(id, { venue: "X" }), expected);
    assert.deepEqual(await remove(id), expected);
  }
  assert.equal(transactions.filter((step) => step === "start").length, 6);
  assert.deepEqual([...matchQueries.writes, ...teamQueries.writes], []);
});
