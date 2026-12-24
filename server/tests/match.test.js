const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Simulation = require("../models/Simulation");

const team1 = newId();
const team2 = newId();
const valid = {
  team1,
  team2,
  format: "T20",
  venue: "MCG",
  startTime: new Date(),
};

const rejects = (doc, field) =>
  assert.rejects(doc.validate(), (error) => field in error.errors);

test("valid matches; isSimulated defaults, incl. old documents", async () => {
  const match = new Match(valid);
  await match.validate();
  assert.equal(match.isSimulated, true);

  await new Match({
    ...valid,
    isSimulated: false,
    tossWinner: team2,
    tossDecision: "bat",
    currentInnings: 4,
  }).validate();

  // hydrate() mimics loading a record saved before isSimulated existed.
  const old = Match.hydrate({ _id: newId(), ...valid });
  assert.equal(old.isSimulated, true);
  await old.validate();
});

test("populated teams still validate", async () => {
  const makeTeam = (name) => new Team({ name, shortName: name, country: name });
  const x = makeTeam("X");
  const y = makeTeam("Y");
  await new Match({ ...valid, team1: x, team2: y, tossWinner: x }).validate();
  await rejects(new Match({ ...valid, team1: x, team2: x }), "team2");
});

test("invalid matches rejected", async () => {
  await rejects(new Match({ ...valid, team2: team1 }), "team2");
  await rejects(new Match({ ...valid, tossWinner: newId() }), "tossWinner");
  await rejects(new Match({ ...valid, currentInnings: 1.5 }), "currentInnings");
  await rejects(new Match({ ...valid, currentInnings: 5 }), "currentInnings");
  await rejects(new Match({ ...valid, venue: "  " }), "venue");
  await rejects(new Match({}), "team1");
});

test("new matches start with no balls and are not demo matches", async () => {
  const match = new Match(valid);
  assert.deepEqual([match.deliveryCount, match.isDemo], [0, false]);

  const demo = new Match({ ...valid, status: "live", isDemo: true, deliveryCount: 250 });
  await demo.validate();
  assert.deepEqual([demo.deliveryCount, demo.isDemo], [250, true]);

  for (const deliveryCount of [-1, 1.5, "many"]) {
    await rejects(new Match({ ...valid, deliveryCount }), "deliveryCount");
  }
  await rejects(new Match({ ...valid, isDemo: "perhaps" }), "isDemo");
});

test("older matches do not get the simulator fields when they are edited", async (t) => {
  const old = Match.hydrate({
    _id: newId(),
    ...valid,
    status: "upcoming",
    currentInnings: 0,
    result: "",
    isSimulated: true,
  });
  assert.deepEqual([old.deliveryCount, old.isDemo], [undefined, undefined]);

  const updateOne = t.mock.method(Match.collection, "updateOne", async () => ({
    matchedCount: 1,
    modifiedCount: 1,
  }));
  old.venue = "Eden Gardens";
  await old.save();
  const [, { $set }] = updateOne.mock.calls[0].arguments;
  assert.equal($set.venue, "Eden Gardens");
  assert.ok(!("deliveryCount" in $set) && !("isDemo" in $set));
});

test("the simulation record is called demo and starts without a match", async () => {
  const nextBallAt = new Date("2027-01-01T00:00:00Z");
  const start = new Simulation({ _id: "demo", nextBallAt });
  await start.validate();
  assert.deepEqual([start._id, start.match, start.turn], ["demo", null, 0]);

  const match = newId();
  const running = new Simulation({ _id: "demo", match, nextBallAt, turn: 7 });
  await running.validate();
  assert.deepEqual([running.match, running.nextBallAt, running.turn], [match, nextBallAt, 7]);
  assert.equal(Simulation.schema.path("match").options.ref, "Match");

  const bad = [
    [{ _id: "other" }, "_id"],
    [{ _id: undefined }, "_id"],
    [{ match: "demo" }, "match"],
    [{ nextBallAt: undefined }, "nextBallAt"],
    [{ nextBallAt: "soon" }, "nextBallAt"],
    [{ turn: -1 }, "turn"],
    [{ turn: 0.5 }, "turn"],
  ];
  for (const [change, field] of bad) {
    await rejects(new Simulation({ _id: "demo", nextBallAt, ...change }), field);
  }
});

test("teams and players shaped like the seed data still pass", async () => {
  const india = { name: "India", shortName: "ind", country: "India", logo: "" };
  await new Team(india).validate();
  await new Player({
    name: "P",
    role: "Batsman",
    battingStyle: "Right-handed",
    team: team1,
  }).validate();
  await rejects(new Team({ ...india, shortName: "TOOLONGNAME" }), "shortName");
});
