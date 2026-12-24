// Runs the seed script against a real MongoDB on this computer. Skipped unless
// TEST_MONGODB_URI is set, and it refuses any address that is not local.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
const test = require("node:test");
const assert = require("node:assert");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { MongoClient } = require("mongoose").mongo;

const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const script = path.join(__dirname, "../seed/seedData.js");

let client;
test.before(async () => {
  if (skip) return;
  client = await new MongoClient(uri).connect();
});
test.after(() => client?.close());

// Gives each test its own new database and removes it afterwards.
const withDatabase = async (work) => {
  const db = client.db(`seedtest_${newId()}`);
  try {
    await work(db);
  } finally {
    await db.dropDatabase();
  }
};

// Starts the script as a separate process, as if typed in another terminal.
// It runs in the temp folder so that it cannot find the project's .env.
const runSeed = (db) =>
  new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      MONGODB_URI: uri,
      MONGODB_DB_NAME: db.databaseName,
    };
    execFile("node", [script], { cwd: os.tmpdir(), env }, (error, out, err) =>
      error ? reject(new Error(out + err)) : resolve(out)
    );
  });

const runTogether = (db, times) =>
  Promise.all(Array.from({ length: times }, () => runSeed(db)));

const read = async (db) => {
  const [teams, players, matches] = await Promise.all(
    ["teams", "players", "matches"].map((name) =>
      db.collection(name).find().sort({ _id: 1 }).toArray()
    )
  );
  return { teams, players, matches };
};

const assertComplete = ({ teams, players, matches }) => {
  assert.deepEqual([teams.length, players.length, matches.length], [2, 10, 1]);
  const teamIds = teams.map((team) => String(team._id));
  for (const id of teamIds) {
    assert.equal(players.filter((p) => String(p.team) === id).length, 5);
  }
  assert.ok(teamIds.includes(String(matches[0].team1)));
  assert.ok(teamIds.includes(String(matches[0].team2)));
};

test("simultaneous processes create no duplicates", { skip }, () =>
  withDatabase(async (db) => {
    const outputs = await runTogether(db, 6);
    assertComplete(await read(db));
    // Across all six processes, each record was created exactly once.
    assert.equal(outputs.join("").split("Created:").length - 1, 13);
  })
);

test("simultaneous processes leave existing records untouched", { skip }, () =>
  withDatabase(async (db) => {
    // Set up like older data: no unique player index, and a match with its own _id.
    const [ind, aus] = [newId(), newId()];
    const date = new Date("2026-01-01T00:00:00Z");
    const stamps = { createdAt: date, updatedAt: date };
    await db.collection("teams").insertMany([
      { _id: ind, name: "India", shortName: "IND", logo: "mine.png", ...stamps },
      { _id: aus, name: "Australia", shortName: "AUS", ...stamps },
    ]);
    await db.collection("players").insertOne({
      name: "Virat Kohli", role: "All-rounder", team: ind, ...stamps,
    });
    await db.collection("matches").insertOne({
      team1: ind, team2: aus, format: "T20", venue: "Melbourne Cricket Ground",
      startTime: date, status: "completed", ...stamps,
    });
    const before = await read(db);

    await runTogether(db, 4);
    const after = await read(db);
    assertComplete(after);
    assert.deepEqual(after.teams, before.teams);
    assert.deepEqual(after.matches, before.matches);
    assert.deepEqual(
      after.players.find((p) => p.name === "Virat Kohli"),
      before.players[0]
    );
  })
);

test("the player index blocks duplicates but allows other teams", { skip }, () =>
  withDatabase(async (db) => {
    await runSeed(db);
    const players = db.collection("players");
    const { _id, ...copy } = await players.findOne({ name: "Pat Cummins" });
    await assert.rejects(players.insertOne({ ...copy }), { code: 11000 });
    await players.insertOne({ ...copy, team: newId() });
  })
);

test("stops without changing records if duplicates already exist", { skip }, () =>
  withDatabase(async (db) => {
    const team = newId();
    await db.collection("players").insertMany([
      { name: "Same Name", team },
      { name: "Same Name", team },
    ]);
    const before = await read(db);
    await assert.rejects(runSeed(db), /Seeding failed/);
    assert.deepEqual(await read(db), before);
  })
);
