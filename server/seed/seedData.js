
require("dotenv").config();

const mongoose = require("mongoose");
const connectDB = require("../config/db");

const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");

const teams = [
  { name: "India", shortName: "IND", country: "India", logo: "" },
  { name: "Australia", shortName: "AUS", country: "Australia", logo: "" },
];

// Grouped by the team's shortName.
const players = {
  IND: [
    { name: "Rohit Sharma", role: "Batsman", battingStyle: "Right-handed" },
    { name: "Virat Kohli", role: "Batsman", battingStyle: "Right-handed" },
    {
      name: "Jasprit Bumrah",
      role: "Bowler",
      battingStyle: "Right-handed",
      bowlingStyle: "Right-arm fast",
    },
    {
      name: "Hardik Pandya",
      role: "All-rounder",
      battingStyle: "Right-handed",
      bowlingStyle: "Right-arm medium-fast",
    },
    { name: "KL Rahul", role: "Wicketkeeper", battingStyle: "Right-handed" },
  ],
  AUS: [
    { name: "David Warner", role: "Batsman", battingStyle: "Left-handed" },
    { name: "Steve Smith", role: "Batsman", battingStyle: "Right-handed" },
    {
      name: "Pat Cummins",
      role: "Bowler",
      battingStyle: "Right-handed",
      bowlingStyle: "Right-arm fast",
    },
    {
      name: "Glenn Maxwell",
      role: "All-rounder",
      battingStyle: "Right-handed",
      bowlingStyle: "Right-arm off-break",
    },
    { name: "Alex Carey", role: "Wicketkeeper", battingStyle: "Left-handed" },
  ],
};

// A fixed _id for the sample match. MongoDB never allows two records with the
// same _id, so two seed processes cannot both create it. A unique index on teams
// and venue would also work, but it would block genuine rematches.
const SAMPLE_MATCH_ID = "6b72696b62757a7a00000001";

const DUPLICATE_KEY = 11000; // MongoDB's error code for breaking a unique index

// Returns the record matching "filter", creating it only if it is missing.
// An existing record is never changed, so its _id and any edits are kept.
const findOrCreate = async (Model, filter, data) => {
  // Upserts skip the model's save rules, so check the data here first.
  const doc = new Model(data);
  await doc.validate();
  const now = new Date();

  // Finding and inserting is one step inside MongoDB (an "upsert").
  // $setOnInsert applies only to a new record, never to an existing one.
  const upsert = () =>
    Model.findOneAndUpdate(
      filter,
      { $setOnInsert: { ...doc.toObject(), createdAt: now, updatedAt: now } },
      {
        upsert: true,
        returnDocument: "after",
        includeResultMetadata: true,
        timestamps: false, // otherwise Mongoose changes updatedAt on existing records
      }
    );

  let result;
  try {
    result = await upsert();
  } catch (error) {
    if (error.code !== DUPLICATE_KEY) throw error;
    // Another process inserted it at the same moment. It exists now, so find it.
    result = await upsert();
  }

  const label = `${Model.modelName} ${data.name || data.venue}`;
  console.log(
    result.lastErrorObject.updatedExisting
      ? "Already exists, left unchanged:"
      : "Created:",
    label
  );
  return result.value;
};

// Adds missing sample data. It never updates or deletes, and it is safe to run
// repeatedly or in several processes at once.
const seedDatabase = async () => {
  // Wait for the unique indexes, because they are what stops duplicates.
  await Promise.all([Team.init(), Player.init(), Match.init()]);

  const teamIds = {};

  for (const team of teams) {
    const saved = await findOrCreate(Team, { shortName: team.shortName }, team);
    teamIds[team.shortName] = saved._id;
  }

  for (const [shortName, squad] of Object.entries(players)) {
    for (const player of squad) {
      const team = teamIds[shortName];
      await findOrCreate(Player, { team, name: player.name }, { ...player, team });
    }
  }

  const fixture = {
    team1: teamIds.IND,
    team2: teamIds.AUS,
    format: "T20",
    venue: "Melbourne Cricket Ground",
  };

  // Matching on the fixture as well finds sample matches made before the fixed
  // _id was introduced. startTime and status are left out, so rescheduling or
  // playing the match does not cause a second one to be created.
  await findOrCreate(
    Match,
    { $or: [{ _id: SAMPLE_MATCH_ID }, fixture] },
    {
      _id: SAMPLE_MATCH_ID,
      ...fixture,
      startTime: new Date("2026-12-25T14:00:00Z"),
      status: "upcoming",
    }
  );
};

const run = async () => {
  try {
    await connectDB();
    console.log("Adding any missing sample data...");
    await seedDatabase();
    console.log("Seeding finished.");
  } catch (error) {
    console.error("Seeding failed:", error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
    console.log("Database connection closed.");
  }
};

// Run only when started directly (node seed/seedData.js), not when a test
// imports this file.
if (require.main === module) {
  run();
}

module.exports = { seedDatabase };
