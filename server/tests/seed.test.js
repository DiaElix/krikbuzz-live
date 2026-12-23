require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const { seedDatabase } = require("../seed/seedData");

const models = [Team, Player, Match];

const matches = (doc, filter) =>
  Object.entries(filter).every(([key, value]) =>
    key === "$or"
      ? value.some((option) => matches(doc, option))
      : String(doc[key]) === String(value)
  );

// Swap the database for arrays. The only write allowed is an insert-only upsert;
// anything that could change or delete an existing record fails the test.
let saved;
test.beforeEach(() => {
  saved = new Map(models.map((Model) => [Model, []]));
  for (const Model of models) {
    Model.init = async () => {};
    Model.collection.findOneAndUpdate = async (filter, update, options) => {
      assert.deepEqual(Object.keys(update), ["$setOnInsert"]);
      assert.equal(options.upsert, true);
      const docs = saved.get(Model);
      const existing = docs.find((doc) => matches(doc, filter));
      if (!existing) docs.push({ ...update.$setOnInsert });
      return {
        value: existing ?? docs.at(-1),
        lastErrorObject: { updatedExisting: Boolean(existing) },
      };
    };
    for (const method of [
      "deleteMany", "deleteOne", "findOneAndDelete", "updateOne", "updateMany",
      "replaceOne", "findOneAndReplace", "bulkWrite", "insertMany", "insertOne",
    ]) {
      Model.collection[method] = () => {
        throw new Error(`Seeding must not call ${method}`);
      };
    }
  }
});

const snapshot = () => JSON.stringify(models.map((Model) => saved.get(Model)));
const counts = () => models.map((Model) => saved.get(Model).length);

test("seeds an empty database with correct relationships", async () => {
  await seedDatabase();
  assert.deepEqual(counts(), [2, 10, 1]);

  const teamIds = saved.get(Team).map((team) => String(team._id));
  for (const id of teamIds) {
    const squad = saved.get(Player).filter((p) => String(p.team) === id);
    assert.equal(squad.length, 5);
  }
  const [match] = saved.get(Match);
  assert.deepEqual([String(match.team1), String(match.team2)], teamIds);
});

test("running again changes nothing", async () => {
  await seedDatabase();
  const before = snapshot();
  await seedDatabase();
  assert.equal(snapshot(), before);
});

test("keeps edited records and adds only what is missing", async () => {
  await seedDatabase();
  const [india] = saved.get(Team);
  const [match] = saved.get(Match);
  india.logo = "my-logo.png";
  match.status = "live";
  match.startTime = new Date("2027-01-01T00:00:00Z");
  const removed = saved.get(Player).pop();
  const before = snapshot();

  await seedDatabase();
  assert.deepEqual(counts(), [2, 10, 1]);
  const restored = saved.get(Player).pop();
  assert.equal(restored.name, removed.name);
  assert.equal(String(restored.team), String(removed.team));
  assert.equal(snapshot(), before);
});
