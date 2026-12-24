const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const Team = require("../models/Team");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");

// Adds each case to a valid base document, then checks that the good ones
// pass and that the bad ones fail on the expected field.
const checkCases = async (Model, base, good, bad) => {
  for (const change of good) {
    await assert.doesNotReject(
      new Model({ ...base, ...change }).validate(),
      JSON.stringify(change)
    );
  }
  for (const [change, field] of bad) {
    await assert.rejects(
      new Model({ ...base, ...change }).validate(),
      (error) => field in error.errors,
      JSON.stringify(change)
    );
  }
};

const team = newId();
const player = newId();

test("innings", () =>
  checkCases(
    Innings,
    { match: newId(), battingTeam: team, bowlingTeam: newId(), inningsNumber: 1 },
    [
      {},
      { runs: 180, wickets: 10, overs: 19.3, balls: 117, extras: { wides: 3 } },
      { inningsNumber: 4 },
    ],
    [
      [{ wickets: 11 }, "wickets"],
      [{ runs: -1 }, "runs"],
      [{ runs: 1.5 }, "runs"],
      [{ balls: -1 }, "balls"],
      [{ overs: -1 }, "overs"],
      [{ inningsNumber: 0 }, "inningsNumber"],
      [{ inningsNumber: 5 }, "inningsNumber"],
      [{ extras: { wides: -1 } }, "extras.wides"],
      [{ extras: { byes: 0.5 } }, "extras.byes"],
      [{ bowlingTeam: team }, "bowlingTeam"],
    ]
  ));

test("the players in an innings", async () => {
  const battingOrder = Array.from({ length: 11 }, newId);
  const bowlers = Array.from({ length: 6 }, newId);
  const [striker, nonStriker] = battingOrder;
  const [bowler] = bowlers;
  const base = {
    match: newId(),
    battingTeam: team,
    bowlingTeam: newId(),
    inningsNumber: 1,
    battingOrder,
    bowlers,
    striker,
    nonStriker,
    bowler,
  };

  await checkCases(
    Innings,
    base,
    [
      {},
      { freeHit: true },
      { bowler: null }, // between overs
      { bowlers: bowlers.slice(0, 5) },
      { striker: battingOrder[10], nonStriker: battingOrder[3] },
      // All out: nobody is left to come in.
      { status: "completed", wickets: 10, striker: null },
      { status: "completed", wickets: 10, nonStriker: null, bowler: null },
    ],
    [
      [{ battingOrder: battingOrder.slice(0, 10) }, "battingOrder"],
      [{ battingOrder: [...battingOrder, newId()] }, "battingOrder"],
      [{ battingOrder: [...battingOrder.slice(0, 10), striker] }, "battingOrder"],
      [{ battingOrder: [], striker: null, nonStriker: null }, "battingOrder"],
      [{ battingOrder: ["someone"] }, "battingOrder.0"],
      [{ bowlers: bowlers.slice(0, 4) }, "bowlers"],
      [{ bowlers: Array.from({ length: 12 }, newId), bowler: null }, "bowlers"],
      [{ bowlers: [...bowlers, bowler] }, "bowlers"],
      [{ bowlers: [...bowlers, striker] }, "bowlers"],
      [{ bowlers: [], bowler: null }, "bowlers"],
      [{ striker: newId() }, "striker"],
      [{ nonStriker: newId() }, "nonStriker"],
      [{ nonStriker: striker }, "nonStriker"],
      [{ bowler: newId() }, "bowler"],
      [{ bowler: striker }, "bowler"],
      [{ striker: null }, "striker"], // still in progress
      [{ nonStriker: null }, "nonStriker"],
      [{ freeHit: "maybe" }, "freeHit"],
    ]
  );

  // An innings from before these fields existed, or not made by the simulator.
  const { match, battingTeam, bowlingTeam, inningsNumber } = base;
  const plain = new Innings({ match, battingTeam, bowlingTeam, inningsNumber });
  await plain.validate();
  assert.equal(plain.battingOrder.length + plain.bowlers.length, 0);
  assert.deepEqual(
    [plain.striker, plain.nonStriker, plain.bowler, plain.freeHit],
    [null, null, null, false]
  );
});

test("innings lists that are null or have empty places are refused", async () => {
  const battingOrder = Array.from({ length: 11 }, newId);
  const bowlers = Array.from({ length: 6 }, newId);
  const plain = { match: newId(), battingTeam: team, bowlingTeam: newId(), inningsNumber: 1 };
  const full = {
    ...plain,
    battingOrder,
    bowlers,
    striker: battingOrder[0],
    nonStriker: battingOrder[1],
    bowler: bowlers[0],
  };
  const refused = (values, field, message) =>
    assert.rejects(new Innings(values).validate(), (error) => {
      assert.equal(error.name, "ValidationError");
      assert.deepEqual(Object.keys(error.errors), [field]);
      assert.match(error.errors[field].message, message);
      return true;
    });

  // Each list has an allowed length, so only the empty place is wrong.
  for (const empty of [null, undefined]) {
    const batters = [...battingOrder.slice(0, 10), empty];
    await refused({ ...full, battingOrder: batters }, "battingOrder", /empty places/);
    await refused({ ...full, bowlers: [...bowlers, empty] }, "bowlers", /empty places/);
  }
  await refused({ ...plain, battingOrder: [null] }, "battingOrder", /empty places/);

  // Mongoose refuses an empty text by itself, and names the exact place.
  await checkCases(Innings, full, [], [
    [{ battingOrder: [...battingOrder.slice(0, 10), ""] }, "battingOrder.10"],
    [{ bowlers: [...bowlers, ""] }, "bowlers.6"],
  ]);

  for (const field of ["battingOrder", "bowlers"]) {
    await refused({ ...full, [field]: null }, field, /must be a list of players/);
    await refused({ ...plain, [field]: null }, field, /must be a list of players/);
  }

  // Ordinary innings, not made by the simulator, have no lists.
  for (const lists of [{}, { battingOrder: [], bowlers: [] }, { battingOrder: undefined }]) {
    await new Innings({ ...plain, ...lists }).validate();
  }
});

test("an innings loaded without its lists can still be validated", async () => {
  const battingOrder = Array.from({ length: 11 }, newId);
  const bowlers = Array.from({ length: 6 }, newId);
  const saved = {
    _id: newId(),
    match: newId(),
    battingTeam: team,
    bowlingTeam: newId(),
    inningsNumber: 1,
    status: "in_progress",
    striker: battingOrder[0],
    nonStriker: battingOrder[1],
    bowler: bowlers[0],
  };
  // hydrate() mimics loading a record. The second value says which fields to load.
  const load = (record, fields) => Innings.hydrate(record, fields);

  await load({ _id: saved._id, status: "in_progress" }, { status: 1 }).validate();
  await load(saved, { battingOrder: 0, bowlers: 0 }).validate();
  await load({ ...saved, battingOrder }, { bowlers: 0 }).validate();
  await load({ ...saved, bowlers }, { battingOrder: 0 }).validate();

  // A list that was loaded is still checked.
  const short = load({ ...saved, battingOrder: battingOrder.slice(0, 9) }, { bowlers: 0 });
  await assert.rejects(short.validate(), (error) => "battingOrder" in error.errors);

  // Removing a list that was loaded is not the same as not loading it.
  const removed = load({ ...saved, battingOrder, bowlers });
  removed.battingOrder = undefined;
  await assert.rejects(removed.validate(), (error) => "battingOrder" in error.errors);

  // A record from before the lists existed.
  const { striker, nonStriker, bowler, ...older } = saved;
  await load(older).validate();
});

test("delivery", () => {
  const wicket = (wicketType) => ({
    isWicket: true,
    wicketType,
    dismissedPlayer: player,
  });
  const wide = { extras: 1, extraType: "wide", isLegalDelivery: false };

  return checkCases(
    Delivery,
    {
      match: newId(),
      innings: newId(),
      sequence: 1,
      overNumber: 0,
      ballNumber: 1,
      batter: player,
      nonStriker: newId(),
      bowler: newId(),
    },
    [
      {},
      { runs: 6 },
      { sequence: 260 },
      wide,
      { runs: 4, extras: 1, extraType: "noBall", isLegalDelivery: false },
      { extras: 4, extraType: "legBye" },
      wicket("bowled"),
      { runs: 1, ...wicket("runOut"), dismissedPlayer: newId() },
      { ...wide, ...wicket("stumped") },
    ],
    [
      [{ sequence: undefined }, "sequence"],
      [{ sequence: 0 }, "sequence"],
      [{ sequence: 1.5 }, "sequence"],
      [{ nonStriker: undefined }, "nonStriker"],
      [{ nonStriker: player }, "nonStriker"], // the batter cannot be at both ends
      [{ runs: -5 }, "runs"],
      [{ ballNumber: 1.5 }, "ballNumber"],
      [{ overNumber: -1 }, "overNumber"],
      [wicket("banana"), "wicketType"],
      [{ isWicket: true, dismissedPlayer: player }, "wicketType"],
      [{ isWicket: true, wicketType: "lbw" }, "dismissedPlayer"],
      [{ wicketType: "lbw" }, "wicketType"],
      [{ extras: 1 }, "extraType"],
      [{ extraType: "bye" }, "extraType"],
      [{ extras: 1, extraType: "wide" }, "isLegalDelivery"],
      [{ isLegalDelivery: false }, "isLegalDelivery"],
    ]
  );
});

test("commentary", () =>
  checkCases(
    Commentary,
    { match: newId(), innings: newId(), sequence: 1, overNumber: 0, text: "Four!" },
    [{}, { ballNumber: 6, eventType: "boundary" }, { sequence: 0 }],
    [
      [{ sequence: undefined }, "sequence"],
      [{ sequence: -1 }, "sequence"],
      [{ sequence: 1.5 }, "sequence"],
      [{ text: "  " }, "text"],
      [{ ballNumber: -1 }, "ballNumber"],
      [{ overNumber: 0.5 }, "overNumber"],
    ]
  ));

// ---- Indexes ----

const NEW_INDEXES = [
  [Innings, { match: 1, inningsNumber: 1 }, true],
  [Delivery, { match: 1, sequence: 1 }, true],
  [Commentary, { match: 1, sequence: 1 }, false],
];

test("the scoring models define their indexes", () => {
  for (const [Model, fields, unique] of NEW_INDEXES) {
    const indexes = Model.schema.indexes();
    assert.equal(indexes.length, 1, Model.modelName);
    assert.deepEqual(indexes[0][0], fields);
    assert.equal(Boolean(indexes[0][1].unique), unique, Model.modelName);
  }
  assert.deepEqual(Simulation.schema.indexes(), []); // _id is always unique
});

// Loads each model again on a connection that is never opened, with the two functions
// that Mongoose uses for this replaced. Returns what it tried to do by itself.
const loadModels = async (t, models) => {
  const tried = [];
  t.mock.method(mongoose.Model, "createCollection", async function () {
    tried.push(`create ${this.modelName}`);
  });
  t.mock.method(mongoose.Model, "ensureIndexes", async function () {
    tried.push(`index ${this.modelName}`);
  });
  const connection = mongoose.createConnection();
  // Creating collections is on by default, but Mongoose waits for a connection before
  // it uses the default. Choosing the same value here means it does not have to wait.
  connection.config.autoCreate = true;
  for (const { modelName, schema } of models) await connection.model(modelName, schema).init();
  return tried;
};

test("loading the scoring models builds no index, and Simulation creates nothing", async (t) => {
  // Team shows what normally happens, so this test would notice if it stopped working.
  assert.deepEqual(await loadModels(t, [Team, Innings, Delivery, Commentary, Simulation]), [
    "create Team",
    "index Team",
    "create Innings",
    "create Delivery",
    "create Commentary",
  ]);
});

test("the scoring indexes are built when a command asks for them", async (t) => {
  for (const [Model, fields, unique] of NEW_INDEXES) {
    const createIndex = t.mock.method(Model.collection, "createIndex", async () => "name");
    await Model.createIndexes();
    assert.equal(createIndex.mock.callCount(), 1);
    const [builtFields, options] = createIndex.mock.calls[0].arguments;
    assert.deepEqual(builtFields, fields);
    assert.equal(Boolean(options.unique), unique);
  }
});
