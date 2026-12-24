// Prepares the database for the demo simulator: three indexes, two invented teams and
// the simulation record. The server never does this by itself.
//   npm run prepare-simulator              only looks, and changes nothing
//   npm run prepare-simulator -- --apply   adds what is missing, after asking first
// It never changes or deletes what is already there. It adds only what the report listed
// as missing before the question. If anything else disappears later, it stops instead of
// bringing it back, because somebody may have deleted it on purpose.
//
// It does not notice these unusual situations:
//   - an extra unique index that would stop the simulator, such as one on "match" only
//   - a missing unique index on team short names, which a normal server start builds
//   - another team that lists a demo player among its own players
require("dotenv").config();

const readline = require("node:readline");
const mongoose = require("mongoose");
const connectDB = require("../config/db");
const redact = require("../utils/redact");
const { inTransaction, claimTeams } = require("../utils/transaction");
const { DEMO_TEAMS } = require("../simulator/demoData");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");

const SCORING_MODELS = [Innings, Delivery, Commentary]; // their indexes are needed
const ALL_MODELS = [Team, Player, ...SCORING_MODELS, Simulation];
const NAMESPACE_NOT_FOUND = 26; // MongoDB's code for "there is no such collection"

const DEMO_PLAYERS = DEMO_TEAMS.flatMap(({ players }) => players);
const TEAM_FIELDS = ["name", "shortName", "country", "logo", "players"];
const PLAYER_FIELDS = ["name", "role", "battingStyle", "bowlingStyle", "team"];

const collectionName = (Model) => Model.collection.collectionName;
const describe = (Model, key, unique) =>
  `${collectionName(Model)}: ${Object.keys(key).join(" + ")}${unique ? " (unique)" : ""}`;

// ---- Looking. Nothing below this line changes anything, until "Changing". ----

// Returns null if the collection does not exist.
const readIndexes = async (Model) => {
  try {
    return await Model.collection.indexes();
  } catch (error) {
    if (error.code === NAMESPACE_NOT_FOUND) return null;
    throw error;
  }
};

// Any other setting, such as one that skips or deletes some records, makes it a
// different index.
const PLAIN_SETTINGS = ["v", "key", "name", "ns", "background", "unique"];
const isSameIndex = (index, key, unique) =>
  JSON.stringify(index.key) === JSON.stringify(key) &&
  Boolean(index.unique) === unique &&
  Object.keys(index).every((setting) => PLAIN_SETTINGS.includes(setting));

// A unique index cannot be built if two records already have the same values.
const hasDuplicates = async (Model, key) => {
  const values = Object.fromEntries(Object.keys(key).map((field) => [field, `$${field}`]));
  const found = await Model.collection
    .aggregate([
      { $group: { _id: values, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 1 },
    ])
    .toArray();
  return found.length > 0;
};

const checkIndexes = async () => {
  const result = { existing: [], missing: [], missingCollections: [], conflicts: [] };
  for (const Model of ALL_MODELS) {
    const indexes = await readIndexes(Model);
    if (indexes === null) result.missingCollections.push(Model);
    for (const { key, unique } of indexes ?? []) {
      result.existing.push(describe(Model, key, unique));
    }
    if (!SCORING_MODELS.includes(Model)) continue;

    for (const [key, { unique = false }] of Model.schema.indexes()) {
      if (indexes?.some((index) => isSameIndex(index, key, unique))) continue;
      const label = describe(Model, key, unique);
      const name = Object.entries(key).flat().join("_"); // the name MongoDB would give it
      const isTaken = indexes?.some(
        (index) => index.name === name || JSON.stringify(index.key) === JSON.stringify(key)
      );
      if (isTaken) {
        result.conflicts.push(`${label}: a similar index with other settings already exists`);
      } else if (unique && indexes && (await hasDuplicates(Model, key))) {
        result.conflicts.push(`${label}: some records already share the same values`);
      } else {
        result.missing.push({ Model, key, unique, label });
      }
    }
  }
  return result;
};

const asText = (value) => String(value ?? "");
const differences = (saved, expected, fields) =>
  fields.filter((field) => asText(saved[field]) !== asText(expected[field]));

// What the simulator needs in its record. Dates and numbers must have the right type,
// because MongoDB would never find a date that was saved as text to be due.
const SIMULATION_CHECKS = {
  match: (value) => value === null || value instanceof mongoose.Types.ObjectId,
  nextBallAt: (value) => value instanceof Date && !Number.isNaN(value.getTime()),
  turn: (value) => Number.isInteger(value) && value >= 0,
};

// Compares the demo records with those in the database. Conflicts name the fields that
// differ, but do not show what is stored in them.
const checkRecords = async (session = null) => {
  const result = { teams: [], players: [], simulation: null, conflicts: [], warnings: [] };
  const { conflicts } = result;
  const teamRecords = DEMO_TEAMS.map(({ record }) => record);
  const teamIds = teamRecords.map(({ _id }) => _id);

  result.teams = await Team.find({
    $or: [
      { _id: { $in: teamIds } },
      { name: { $in: teamRecords.map(({ name }) => name) } },
      { shortName: { $in: teamRecords.map(({ shortName }) => shortName) } },
    ],
  })
    .collation({ locale: "en", strength: 2 }) // "demo comets" is the same name
    .session(session)
    .lean();
  for (const team of result.teams) {
    const expected = teamRecords.find(({ _id }) => _id === String(team._id));
    if (!expected) {
      conflicts.push(`Team ${team._id} already uses the name or short name of a demo team`);
      continue;
    }
    const wrong = differences(team, expected, TEAM_FIELDS);
    if (wrong.length > 0) {
      conflicts.push(`Team ${team._id} (${expected.name}) has a different ${wrong.join(", ")}`);
    }
  }

  result.players = await Player.find({
    $or: [{ _id: { $in: DEMO_PLAYERS.map(({ _id }) => _id) } }, { team: { $in: teamIds } }],
  })
    .session(session)
    .lean();
  for (const player of result.players) {
    const expected = DEMO_PLAYERS.find(({ _id }) => _id === String(player._id));
    if (!expected) {
      conflicts.push(`Player ${player._id} is in a demo team, but is not a demo player`);
      continue;
    }
    const wrong = differences(player, expected, PLAYER_FIELDS);
    if (wrong.length > 0) {
      conflicts.push(`Player ${player._id} (${expected.name}) has a different ${wrong.join(", ")}`);
    }
  }

  // The simulation record changes while a match is played, so it cannot be compared with
  // fixed values. A damaged one is a conflict. It is never repaired here.
  result.simulation = await Simulation.findOne({ _id: "demo" }).session(session).lean();
  if (result.simulation) {
    const { simulation } = result;
    const damaged = Object.keys(SIMULATION_CHECKS).filter(
      (field) => !SIMULATION_CHECKS[field](simulation[field])
    );
    if (damaged.length > 0) {
      conflicts.push(`The simulation record has a missing or invalid ${damaged.join(", ")}`);
    }
    if (simulation.match && !damaged.includes("match")) {
      const match = await Match.findOne({ _id: simulation.match }).session(session).lean();
      if (!match) {
        // Only a warning, because this can happen normally: somebody deleted the demo
        // match. The simulator must then start a new one. Nothing is repaired here.
        result.warnings.push(
          `The simulation record points to match ${simulation.match}, which does not exist`
        );
      } else if (match.isDemo !== true) {
        conflicts.push("The simulation record points to a match that is not a demo match");
      }
    }
  }

  const isSaved = (records, { _id }) => records.some((saved) => String(saved._id) === _id);
  result.missingTeams = DEMO_TEAMS.filter(({ record }) => !isSaved(result.teams, record));
  result.missingPlayers = DEMO_PLAYERS.filter((player) => !isSaved(result.players, player));
  return result;
};

// The name of each item that this command can add. The list of missing items and the list
// of added items both use these.
const ITEM = {
  collection: (Model) => `collection ${collectionName(Model)}`,
  index: ({ label }) => `index ${label}`,
  team: ({ record }) => `team ${record.name}`,
  player: ({ name }) => `player ${name}`,
  simulation: "simulation record",
};

const missingRecords = ({ missingTeams, missingPlayers, simulation }) => [
  ...missingTeams.map(ITEM.team),
  ...missingPlayers.map(ITEM.player),
  ...(simulation ? [] : [ITEM.simulation]),
];

const inspect = async () => {
  const indexes = await checkIndexes();
  const records = await checkRecords();
  const conflicts = [...indexes.conflicts, ...records.conflicts];
  const missing = [
    ...indexes.missingCollections.map(ITEM.collection),
    ...indexes.missing.map(ITEM.index),
    ...missingRecords(records),
  ];
  const isReady = conflicts.length === 0 && missing.length === 0;
  return { indexes, records, conflicts, warnings: records.warnings, missing, isReady };
};

const showList = (log, title, items) => {
  log(`${title}:`);
  for (const item of items.length > 0 ? items : ["none"]) log(`  - ${item}`);
};

const show = ({ indexes, records, conflicts, warnings }, log) => {
  const count = (all, missing) => `${all.length - missing.length} of ${all.length}`;
  log(`Database: ${mongoose.connection.name}`);
  showList(log, "Existing indexes", indexes.existing);
  showList(log, "Missing indexes", indexes.missing.map(({ label }) => label));
  showList(log, "Missing collections", indexes.missingCollections.map(collectionName));
  showList(log, "Existing demo records", [
    `teams: ${count(DEMO_TEAMS, records.missingTeams)}`,
    `players: ${count(DEMO_PLAYERS, records.missingPlayers)}`,
    `simulation record: ${records.simulation ? "yes" : "no"}`,
  ]);
  showList(log, "Warnings", warnings);
  showList(log, "Conflicts", conflicts);
};

// ---- Changing ----

// "approved" lists what was missing in the report that the person said yes to. An item
// that is missing now but is not in that list was there before, so it must not be added.
// The opposite is fine: an approved item that somebody else has added is skipped.
const checkApproved = (missing, approved) => {
  const disappeared = missing.filter((item) => !approved.includes(item));
  if (disappeared.length > 0) {
    throw new Error(
      `Not missing in the report you approved, but missing now: ${disappeared.join(", ")}`
    );
  }
};

// Adds the missing records, all or none. They are looked up again here, because the
// database may have changed since the first look. An insert can never replace a record:
// if the ID is taken, MongoDB refuses it and nothing is saved. Returns what was added.
const addRecords = async (approved) => {
  let added;
  await inTransaction(async (session) => {
    added = []; // empty again if MongoDB asks for the transaction to be started again
    const records = await checkRecords(session);
    const { missingTeams, missingPlayers, simulation, conflicts } = records;
    if (conflicts.length > 0) throw new Error(`New conflict: ${conflicts.join("; ")}`);
    checkApproved(missingRecords(records), approved); // also each time it starts again

    // Stops an existing team from being deleted while players are added to it. This
    // changes only its hidden version number. See claimTeams.
    const isNew = (id) => missingTeams.some(({ record }) => record._id === id);
    const teamIds = [...new Set(missingPlayers.map(({ team }) => team))];
    const gone = await claimTeams(teamIds.filter((id) => !isNew(id)), session);
    if (gone.length > 0) throw new Error("A demo team was deleted at the same time");

    for (const team of missingTeams) {
      await new Team(team.record).save({ session });
      added.push(ITEM.team(team));
    }
    for (const player of missingPlayers) {
      await new Player(player).save({ session });
      added.push(ITEM.player(player));
    }
    if (!simulation) {
      await new Simulation({ _id: "demo", nextBallAt: new Date() }).save({ session });
      added.push(ITEM.simulation);
    }
  });
  return added;
};

// Does one step at a time, and adds what each finished step added to "done".
const apply = async ({ indexes }, approved, done) => {
  for (const Model of indexes.missingCollections) {
    await Model.createCollection();
    done.push(ITEM.collection(Model));
  }
  for (const index of indexes.missing) {
    const { Model, key, unique } = index;
    await Model.collection.createIndex(key, unique ? { unique } : {});
    done.push(ITEM.index(index));
  }
  done.push(...(await addRecords(approved)));
};

// Returns whether it succeeded. "confirm" is asked before anything is changed. Without
// it, this only looks.
const prepareSimulator = async ({ confirm, log = console.log } = {}) => {
  const first = await inspect();
  show(first, log);
  if (first.conflicts.length > 0) {
    log("Stopped because of the conflicts above. Nothing was changed.");
    return false;
  }
  if (first.isReady) {
    const except = first.warnings.length > 0 ? ", except for the warning above" : "";
    log(`Everything is ready${except}. Nothing was changed.`);
    return true;
  }
  if (!confirm) {
    log("Not ready yet. Nothing was changed. To add what is missing, run:");
    log("  npm run prepare-simulator -- --apply");
    return true;
  }
  if (!(await confirm())) {
    log("Cancelled. Nothing was changed.");
    return false;
  }

  const approved = first.missing;
  const done = [];
  let last;
  try {
    // Somebody may have changed the database while the question was on the screen.
    const latest = await inspect();
    if (latest.conflicts.length > 0) {
      showList(log, "New conflicts", latest.conflicts);
      log("Stopped because of the conflicts above. Nothing was changed.");
      return false;
    }
    checkApproved(latest.missing, approved);
    await apply(latest, approved, done);
    last = await inspect();
    if (!last.isReady) {
      const problems = [...last.conflicts, ...last.missing.map((item) => `missing: ${item}`)];
      throw new Error(`The final check failed: ${problems.join("; ")}`);
    }
  } catch (error) {
    log(`Failed: ${redact(error.message)}`);
    showList(log, "Added before that, and kept", done);
    log("Run this command again without --apply to see a new report.");
    return false;
  }
  showList(log, "Added", done);
  if (last.warnings.length > 0) showList(log, "Warnings that remain", last.warnings);
  log("Done. The database is ready for the simulator.");
  return true;
};

// Only exactly "yes" counts. If the input ends without an answer, that means no.
const confirmInTerminal = (input = process.stdin, output = process.stdout) =>
  new Promise((resolve) => {
    const terminal = readline.createInterface({ input, output });
    terminal.once("close", () => resolve(false));
    terminal.question('Type "yes" to add what is missing to this database: ', (answer) => {
      resolve(answer === "yes");
      terminal.close();
    });
  });

// Tests pass their own input and output.
const run = async (args, input = process.stdin, output = process.stdout) => {
  const wantsApply = args.length === 1 && args[0] === "--apply";
  if (args.length > 0 && !wantsApply) {
    console.error("Usage: npm run prepare-simulator [-- --apply]");
    process.exitCode = 1;
    return;
  }
  if (wantsApply && !input.isTTY) {
    console.error("--apply asks a question, so it must be run by a person in a terminal.");
    process.exitCode = 1;
    return;
  }

  // Connecting normally creates missing collections and indexes. This command must
  // change nothing until the question has been answered.
  mongoose.set({ autoCreate: false, autoIndex: false });
  try {
    await connectDB();
    const confirm = wantsApply ? () => confirmInTerminal(input, output) : undefined;
    const succeeded = await prepareSimulator({ confirm });
    if (!succeeded) process.exitCode = 1;
  } catch (error) {
    console.error("Could not check the database:", redact(error.message));
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

// Only when started from the terminal, not when loaded by a test.
if (require.main === module) run(process.argv.slice(2));

module.exports = { inspect, prepareSimulator, confirmInTerminal, run };
