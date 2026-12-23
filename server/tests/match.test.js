const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");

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
