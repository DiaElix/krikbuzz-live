// Changes the demo names in a real MongoDB on this computer, also during a match. Skipped
// unless TEST_MONGODB_URI is set. How to start one is at the top of simulator.db.test.js.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
require("dotenv").config = () => ({ parsed: {} }); // these tests must never load .env

const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");
const { DEMO_TEAMS, PREVIOUS, VENUE } = require("../simulator/demoData");
const { inspect, prepareSimulator } = require("../scripts/prepareSimulator");
const { playTurn } = require("../simulator/playTurn");
const { updateNames } = require("../simulator/updateNames");

const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const [OLD] = PREVIOUS;
const PLAYERS = DEMO_TEAMS.flatMap(({ players }) => players);

let now = Date.now();
const play = () => playTurn({ clock: () => (now += 5000) });
const playUntil = async (isDone) => {
  for (let i = 0; i < 700; i++) {
    const turn = await play();
    if (isDone(turn)) return turn;
  }
  return assert.fail("It never happened");
};
const demoMatch = async () => Match.findById((await Simulation.findById("demo")).match).lean();
// Everything saved that the change must not touch.
const history = async () => [await Delivery.find().lean(), await Commentary.find().lean()];

// Puts back what a server with the old names would have saved.
const useOldNames = async () => {
  for (const [index, { record }] of DEMO_TEAMS.entries()) {
    const values = { name: OLD.teams[index], shortName: OLD.shortNames[index], country: "Demo" };
    await Team.updateOne({ _id: record._id }, { $set: values });
  }
  for (const [index, { _id }] of PLAYERS.entries()) {
    await Player.updateOne({ _id }, { $set: { name: `Old Name${index}` } });
  }
};
const useOldMatch = async () => {
  const { _id, result } = await demoMatch();
  const old = DEMO_TEAMS.reduce((text, { record }, i) => text.replace(record.name, OLD.teams[i]), result);
  await Match.updateOne({ _id }, { $set: { venue: OLD.venue, result: old } });
};

test.before(async () => {
  if (skip) return;
  await mongoose.connection.openUri(uri, { dbName: `namestest_${newId()}`, directConnection: true });
  await Promise.all(Object.values(mongoose.models).map((Model) => Model.init()));
  // The sample teams of the seed script have the same names, and other short names.
  await Team.create(
    { name: "India", shortName: "IND", country: "India" },
    { name: "Australia", shortName: "AUS", country: "Australia" }
  );
  assert.ok(await prepareSimulator({ confirm: async () => true, log: () => {} }));
});
test.after(async () => {
  if (skip) return;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test("a match goes on after the names change in each of its innings", { skip }, async () => {
  let turn = await play();
  for (const innings of [1, 2]) {
    if (turn.innings !== innings) turn = await playUntil((one) => one.innings === innings);
    await useOldNames();
    await useOldMatch();
    assert.equal((await inspect()).isReady, false);
    const before = await history();

    assert.equal(await updateNames(), true);
    assert.deepEqual((await inspect()).conflicts, []);
    assert.equal((await inspect()).isReady, true);
    assert.deepEqual(await history(), before);
    assert.equal(await updateNames(), false); // nothing is left to do
    const next = await play();
    assert.deepEqual([next.match, next.sequence], [turn.match, turn.sequence + 1]);
  }
  assert.equal(await Team.countDocuments(), 4);
  assert.equal(await Player.countDocuments(), 22);
});

test("the next match starts after one that ended with the old names", { skip }, async () => {
  await playUntil((turn) => turn.isMatchOver);
  await useOldNames();
  await useOldMatch();
  assert.equal((await demoMatch()).venue, OLD.venue);
  assert.equal(await updateNames(), true);
  assert.equal((await play()).isNewMatch, true);
  assert.equal((await demoMatch()).venue, VENUE);
});

test("a wrong result still stops the simulator", { skip }, async () => {
  await playUntil((turn) => turn.isMatchOver);
  const { _id, result } = await demoMatch();
  await Match.updateOne({ _id }, { $set: { result: "Demo Comets won by 99 runs" } });
  await assert.rejects(play(), /damaged: result/);
  await Match.updateOne({ _id }, { $set: { result } });
  await play();
});

test("servers that start together, and players who changed places", { skip }, async () => {
  await useOldNames();
  await Promise.all([updateNames(), updateNames(), updateNames()]);
  assert.equal((await inspect()).isReady, true);

  const [one, two] = PLAYERS;
  await Player.updateOne({ _id: one._id }, { $set: { name: "Nobody" } });
  await Player.updateOne({ _id: two._id }, { $set: { name: one.name } });
  await Player.updateOne({ _id: one._id }, { $set: { name: two.name } });
  assert.equal(await updateNames(), true);
  assert.equal((await inspect()).isReady, true);
});

test("a team with a name that somebody else gave it is left alone", { skip }, async () => {
  const { _id, name } = DEMO_TEAMS[0].record;
  await Team.updateOne({ _id }, { $set: { name: "Another Name" } });
  assert.equal(await updateNames(), false);
  assert.equal((await inspect()).isReady, false);
  await Team.updateOne({ _id }, { $set: { name } });
});
