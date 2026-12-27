const { newId } = require("./setup");
const fakeCollection = require("./fakeCollection");
const { fakeTransactions } = fakeCollection;
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");
const { DEMO_TEAMS } = require("../simulator/demoData");
const { playTurn, SimulatorError, TURN_EVERY, MIN_GAP } = require("../simulator/playTurn");
const text = require("../simulator/commentary");

const MODELS = [Team, Player, Match, Innings, Delivery, Commentary, Simulation];
const START = Date.parse("2027-01-01T10:00:00Z");
const { MongoServerError } = mongoose.mongo;
const TRANSIENT = "TransientTransactionError";
const UNKNOWN = "UnknownTransactionCommitResult";
const labelled = (label) => new MongoServerError({ message: label, errorLabels: [label] });
const serverError = (message) => new MongoServerError({ message });

// The same numbers for the same seed, so that a failure can be repeated.
const seeded = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const always = (number) => () => number;
// With these, randomBall always chooses the same kind of ball. They make short matches.
const SINGLE = always(0.5);
const CAUGHT = always(0.963);

// A pretend database after "prepare-simulator". Duplicates are refused as the unique
// indexes in the schemas say. "now" is the time that playTurn sees.
let db;
const setUp = () => {
  const docs = {
    Team: DEMO_TEAMS.map(({ record }) => ({ ...new Team(record).toObject(), __v: 0 })),
    Player: DEMO_TEAMS.flatMap(({ players }) => players.map((p) => new Player(p).toObject())),
    Simulation: [{ _id: "demo", match: null, nextBallAt: new Date(START), turn: 0 }],
  };
  db = { docs: {}, queries: {}, now: START, transactions: fakeTransactions() };
  for (const Model of MODELS) {
    const name = Model.modelName;
    db.docs[name] = docs[name] ?? [];
    const uniqueKeys = Model.schema
      .indexes()
      .filter(([, { unique }]) => unique)
      .map(([key]) => Object.keys(key));
    db.queries[name] = fakeCollection(Model, db.docs[name], { uniqueKeys });
  }

  // The driver starts a transaction again for up to 2 minutes. A step outside the
  // transaction can conflict with it every time, so stop early with a clear failure.
  const { startSession } = mongoose.connection;
  mongoose.connection.startSession = async () => {
    const session = await startSession();
    const { startTransaction } = session;
    let attempts = 0;
    session.startTransaction = (options) => {
      attempts++;
      assert.ok(attempts <= 30, "The transaction was started again too often");
      startTransaction(options);
    };
    return session;
  };
  return db;
};
const copy = () => JSON.parse(JSON.stringify(db.docs));
const play = (random = SINGLE) => playTurn({ clock: () => db.now, random });
const next = (random) => {
  db.now += TURN_EVERY;
  return play(random);
};
const simulation = () => db.docs.Simulation[0];

// The simulator reads the deliveries as a short text, and reads the full records only if that
// does not show that everything is right. This changes the text, to test the second way.
const changeShortText = (change) => {
  const { aggregate } = Delivery.collection;
  Delivery.collection.aggregate = (...args) => ({
    toArray: async () => change(await aggregate(...args).toArray()),
  });
  return () => (Delivery.collection.aggregate = aggregate);
};
// As the simulator was before the short text: every ball is checked with the full records.
const playFull = async (random) => {
  const undo = changeShortText(() => []);
  return play(random).finally(undo);
};

// Runs "around" instead of the commit of the next transaction. It gets the real commit.
const aroundNextCommit = (around) => {
  const startSession = mongoose.connection.startSession;
  mongoose.connection.startSession = async () => {
    mongoose.connection.startSession = startSession;
    const session = await startSession();
    const commit = session.commitTransaction;
    session.commitTransaction = async () => {
      session.commitTransaction = commit;
      await around(commit);
    };
    return session;
  };
};
const matchOf = ({ match }) => db.docs.Match.find(({ _id }) => String(_id) === match);
const ofMatch = (Model, match) =>
  db.docs[Model].filter((doc) => String(doc.match) === String(match._id ?? match));

// All records of a match exactly as they are stored, with their types and field order.
const stored = (match) =>
  ["Match", "Innings", "Delivery", "Commentary"].flatMap((name) =>
    db.docs[name]
      .filter((doc) => String(name === "Match" ? doc._id : doc.match) === String(match))
      .map((doc) => mongoose.mongo.BSON.serialize(doc).toString("hex"))
  );

// Plays turns until "isEnough" is true for the result of one.
const playUntil = async (isEnough, random) => {
  for (let turns = 0; turns < 700; turns++) {
    const result = await next(random);
    if (isEnough(result)) return result;
  }
  throw new Error("This never happened");
};

// Adds up a match again from its deliveries, without the scoring engine.
const checkMatch = (match) => {
  const deliveries = ofMatch("Delivery", match);
  assert.deepEqual(
    deliveries.map(({ sequence }) => sequence),
    deliveries.map((_, index) => index + 1)
  );
  assert.equal(match.deliveryCount, deliveries.length);

  const allInnings = ofMatch("Innings", match);
  assert.deepEqual(
    allInnings.map(({ inningsNumber }) => inningsNumber),
    [1, 2].slice(0, match.currentInnings)
  );
  for (const innings of allInnings) {
    const balls = deliveries.filter((ball) => String(ball.innings) === String(innings._id));
    const total = (value) => balls.reduce((sum, ball) => sum + value(ball), 0);
    const legal = total((ball) => Number(ball.isLegalDelivery));
    assert.equal(innings.runs, total(({ runs, extras }) => runs + extras));
    assert.equal(innings.wickets, total(({ isWicket }) => Number(isWicket)));
    assert.equal(innings.balls, legal);
    assert.equal(innings.overs, Number(`${Math.floor(legal / 6)}.${legal % 6}`));
    const kinds = { wide: "wides", noBall: "noBalls", bye: "byes", legBye: "legByes" };
    for (const [type, field] of Object.entries(kinds)) {
      const extras = total((ball) => (ball.extraType === type ? ball.extras : 0));
      assert.equal(innings.extras[field], extras, field);
    }
  }

  // A chase stops with the ball that passes the target, not later.
  const [first, second] = allInnings;
  if (second?.runs > first.runs) {
    const { runs, extras } = deliveries.at(-1);
    assert.ok(second.runs - runs - extras <= first.runs);
    assert.equal(second.status, "completed");
  }

  const commentary = ofMatch("Commentary", match);
  for (const ball of deliveries) {
    const texts = commentary.filter((item) => String(item.delivery) === String(ball._id));
    assert.equal(texts[0].text, ball.commentary);
    assert.doesNotMatch(ball.commentary, /undefined|null/);
    assert.ok(texts.every(({ sequence }) => sequence === ball.sequence));
  }
  const events = commentary.map(({ eventType }) => eventType);
  const isOver = match.status === "completed";
  assert.equal(events.filter((event) => event === "inningsBreak").length, match.currentInnings - 1);
  assert.equal(events.filter((event) => event === "matchResult").length, isOver ? 1 : 0);
  return { deliveries, innings: allInnings, commentary };
};

// ---- Whole matches ----

test("the first turn starts a match and plays its first ball", async () => {
  setUp();
  const result = await play();
  assert.deepEqual(
    [result.turn, result.innings, result.sequence, result.isNewMatch, result.isMatchOver],
    [1, 1, 1, true, false]
  );
  const [match] = db.docs.Match;
  assert.equal(String(match._id), result.match);
  assert.deepEqual(
    [match.status, match.isDemo, match.isSimulated, match.format, match.currentInnings],
    ["live", true, true, "T20", 1]
  );
  assert.equal(match.startTime.getTime(), START);
  assert.deepEqual([simulation().match, simulation().turn], [match._id, 1]);
  const { deliveries, commentary, innings } = checkMatch(match);
  assert.deepEqual([deliveries.length, innings.length], [1, 1]);
  assert.equal(String(deliveries[0]._id), result.delivery);
  assert.match(commentary[0].text, /^(India|Australia) won the toss and chose to bowl\.$/);
  assert.deepEqual([commentary[0].sequence, commentary[0].delivery], [0, null]);
  assert.deepEqual(db.docs.Team.map(({ __v }) => __v), [1, 1]); // both teams were claimed
});

test("every field that is saved passes the models' own checks", async () => {
  setUp();
  await playUntil((result) => result.isMatchOver, seeded(5));
  for (const Model of [Match, Innings, Delivery, Commentary, Simulation]) {
    for (const doc of db.docs[Model.modelName]) {
      await new Model(doc).validate();
      const unknown = Object.keys(doc).filter((field) => !Model.schema.path(field));
      assert.deepEqual(unknown.filter((field) => field !== "extras"), []);
    }
  }
});

test("whole matches are played ball by ball, and each is followed by a new one", async () => {
  setUp();
  const random = seeded(2);
  const results = [];
  for (let number = 1; number <= 3; number++) {
    let turns = 0;
    const seen = new Set();
    await playUntil((result) => {
      turns++;
      assert.equal(result.sequence, turns); // one ball for each turn, with no pause
      assert.equal(result.isNewMatch, turns === 1);
      assert.ok(!seen.has(result.delivery));
      seen.add(result.delivery);
      return result.isMatchOver;
    }, random);
    assert.equal(db.docs.Match.length, number);
    const match = db.docs.Match[number - 1];
    const { innings, commentary } = checkMatch(match);
    assert.equal(match.status, "completed");
    assert.equal(commentary.at(-1).text, match.result);
    assert.equal(commentary.at(-1).eventType, "matchResult");
    assert.ok(innings.every(({ status }) => status === "completed"));
    assert.equal(String(innings[0].battingTeam), String(innings[1].bowlingTeam));
    results.push(match.result);
  }
  for (const result of results) {
    assert.match(result, /^((India|Australia) won by \d+ (run|wicket)s?|Match tied)$/);
  }
  assert.equal(db.docs.Delivery.length, simulation().turn);
});

test("a finished match's stored records never change again", async () => {
  setUp();
  const random = seeded(7);
  const { match, sequence } = await playUntil((result) => result.isMatchOver, random);
  const before = stored(match);
  // The match, 2 innings, and for each ball a delivery and a text. The other three texts
  // are for the toss, the innings break and the result.
  assert.equal(before.length, 1 + 2 + sequence * 2 + 3);
  for (let ball = 1; ball <= 20; ball++) {
    await next(random);
    assert.deepEqual(stored(match), before);
  }
  await playUntil((result) => result.isMatchOver, random);
  await next(random);
  assert.equal(db.docs.Match.length, 3);
  assert.deepEqual(stored(match), before);
});

test("the three kinds of result", async () => {
  const play10 = async (random) => playUntil((result) => result.isInningsOver, random);
  const result = async (firstRandom, secondRandom) => {
    setUp();
    await play10(firstRandom);
    const last = await play10(secondRandom);
    assert.equal(last.isMatchOver, true);
    checkMatch(matchOf(last));
    return matchOf(last).result;
  };
  // All out for 0, and then one run wins it.
  assert.match(await result(CAUGHT, SINGLE), /^(India|Australia) won by 10 wickets$/);
  assert.equal(await result(CAUGHT, CAUGHT), "Match tied");
  assert.match(await result(SINGLE, CAUGHT), /^(India|Australia) won by 120 runs$/);
});

test("the second innings starts with the turn after the first, with a target", async () => {
  setUp();
  const end = await playUntil((result) => result.isInningsOver, CAUGHT);
  assert.deepEqual([end.innings, end.isMatchOver], [1, false]);
  const match = matchOf(end);
  const [first, second] = db.docs.Innings;
  assert.deepEqual([match.status, match.currentInnings], ["live", 2]);
  assert.deepEqual([first.status, first.wickets, first.striker], ["completed", 10, null]);
  assert.deepEqual([second.status, second.balls, second.runs], ["in_progress", 0, 0]);
  const pause = db.docs.Commentary.at(-1);
  assert.equal(pause.eventType, "inningsBreak");
  assert.match(pause.text, /^(India|Australia) finish on 0 for 10\. (India|Australia) need 1 run to win\.$/);

  const start = await next(CAUGHT);
  assert.deepEqual([start.innings, start.sequence, start.isNewMatch], [2, end.sequence + 1, false]);
});

// ---- Time ----

test("nothing is written before the next ball is due", async () => {
  setUp();
  await play();
  const before = copy();
  for (const wait of [0, 1, TURN_EVERY - 1]) {
    db.now = START + wait;
    assert.equal(await play(), null);
    assert.deepEqual(copy(), before);
    // Both steps, the claim and the check of the record, used the transaction.
    const session = db.transactions.sessions.at(-1);
    assert.deepEqual(db.queries.Simulation.sessions.slice(-2), [session, session]);
  }
  db.now = START + TURN_EVERY;
  assert.equal((await play()).sequence, 2);
});

test("the next ball is due 2.2 s after the start, and at least 1 s after the work", async (t) => {
  assert.deepEqual([TURN_EVERY, MIN_GAP], [2200, 1000]);
  const cases = [
    [0, 2200],
    [300, 2200],
    [1500, 2500],
    [2000, 3000],
    [3000, 4000],
  ];
  for (const [work, expected] of cases) {
    setUp();
    // The work takes time in the last step before the schedule is saved.
    const insertOne = Innings.collection.insertOne;
    t.mock.method(Innings.collection, "insertOne", async (...args) => {
      db.now += work;
      return insertOne(...args);
    });
    const { nextBallAt } = await play();
    assert.equal(nextBallAt.getTime() - START, expected);
    assert.equal(simulation().nextBallAt.getTime(), nextBallAt.getTime());
    t.mock.restoreAll();
  }
  // So this is not a promise of a ball every 3 seconds. Slow work, as in the last case,
  // makes the gap longer.
});

test("after a slow commit the next ball is due at once, but only one is played", async () => {
  setUp();
  // The schedule is saved before the commit, so it cannot include the commit's own
  // time. Here the commit takes 5 seconds, and the next ball is due at once. This is a
  // known limit: viewers may see two balls close together, and there is no guarantee of
  // a ball every 3 seconds.
  aroundNextCommit(async (commit) => {
    db.now += 5000;
    await commit();
  });
  await play();
  assert.ok(simulation().nextBallAt.getTime() < db.now);
  assert.equal((await play()).sequence, 2);
  assert.equal(await play(), null); // only one ball, and then the normal pace again
  assert.equal(simulation().nextBallAt.getTime(), db.now + TURN_EVERY);
});

test("after a long pause it plays one ball and does not catch up", async () => {
  setUp();
  await play();
  db.now += 60 * 60 * 1000;
  assert.equal((await play()).sequence, 2);
  assert.equal(await play(), null);
  assert.equal(await play(), null);
  assert.equal(simulation().nextBallAt.getTime(), db.now + TURN_EVERY);
  assert.equal(db.docs.Delivery.length, 2);
});

// ---- Several simulators, and starting again ----

test("simulators that run at once never play the same ball", async () => {
  setUp();
  let matches = 0;
  for (let turn = 1; turn <= 45; turn++) {
    const all = await Promise.all([play(CAUGHT), play(CAUGHT), play(CAUGHT)]);
    const winners = all.filter(Boolean);
    assert.equal(winners.length, 1, `${winners.length} simulators played turn ${turn}`);
    if (winners[0].isMatchOver) matches++;
    assert.deepEqual([simulation().turn, db.docs.Delivery.length], [turn, turn]);
    db.now += TURN_EVERY;
  }
  assert.equal(matches, 2);
  assert.equal(db.docs.Match.length, 3);
  for (const match of db.docs.Match) checkMatch(match);
});

test("a program that has just started continues the match", async () => {
  setUp();
  const random = seeded(9);
  for (let turn = 0; turn < 40; turn++) await next(random);
  // Loads the code again, as a new program would, so nothing is left in memory.
  const file = require.resolve("../simulator/playTurn");
  const old = require.cache[file];
  delete require.cache[file];
  const fresh = require("../simulator/playTurn").playTurn;
  require.cache[file] = old;
  assert.notEqual(fresh, playTurn);
  for (let turn = 41; turn <= 80; turn++) {
    db.now += TURN_EVERY;
    const result = await fresh({ clock: () => db.now, random });
    assert.deepEqual([result.turn, result.isNewMatch], [turn, false]);
  }
  checkMatch(db.docs.Match[0]);
});

test("the unique indexes are a second barrier against a repeated ball", async () => {
  setUp();
  await play();
  for (const Model of [Delivery, Innings]) {
    const [saved] = db.docs[Model.modelName];
    await assert.rejects(new Model({ ...saved, _id: newId() }).save(), { code: 11000 });
    // The same number is allowed in another match.
    await new Model({ ...saved, _id: newId(), match: newId() }).save();
  }
});

// ---- Transactions ----

// Every method that writes, in the order in which a turn calls them.
const WRITE_METHODS = ["insertOne", "updateOne", "findOneAndUpdate", "deleteOne"];
const watch = (methods) => (t, failAt = Infinity, makeError) => {
  const steps = [];
  for (const Model of MODELS) {
    for (const method of methods) {
      const original = Model.collection[method];
      if (["find", "aggregate"].includes(method)) {
        t.mock.method(Model.collection, method, (...args) => ({
          toArray: async () => {
            steps.push(`${Model.modelName} ${method}`);
            if (steps.length === failAt) throw makeError();
            return original(...args).toArray();
          },
        }));
        continue;
      }
      t.mock.method(Model.collection, method, async (...args) => {
        steps.push(`${Model.modelName} ${method}`);
        if (steps.length === failAt) throw makeError();
        return original(...args);
      });
    }
  }
  return steps;
};

const watchWrites = watch(WRITE_METHODS);
const watchReads = watch(["find", "findOne", "countDocuments", "aggregate"]);

const CLAIM = ["Simulation findOneAndUpdate", "Match findOneAndUpdate"];
const BALL = ["Delivery insertOne", "Commentary insertOne"];
const LAST = "Simulation updateOne";
const NEW_MATCH = [
  "Simulation findOneAndUpdate",
  "Team updateOne",
  "Team updateOne",
  "Match insertOne",
  "Commentary insertOne",
  ...BALL,
  "Innings insertOne",
  LAST,
];
const SCORES = ["Innings find", "Delivery aggregate"];
const FULL_SCORES = [...SCORES, "Innings find", "Delivery find"];
const START_CHECKS = ["Match findOne", "Player countDocuments"];
// How to reach each kind of turn, and what that turn must write and read.
const TURNS = {
  "the first match": [async () => {}, NEW_MATCH, START_CHECKS],
  "an ordinary ball": [() => play(), [...CLAIM, ...BALL, "Innings updateOne", LAST], SCORES],
  "a ball that needs the full records": [
    async () => {
      await play();
      changeShortText(([{ text }]) => [{ text: text.replace("F", "!") }]);
    },
    [...CLAIM, ...BALL, "Innings updateOne", LAST],
    FULL_SCORES,
  ],
  "the end of the first innings": [
    async () => {
      await play(CAUGHT);
      for (let ball = 2; ball <= 9; ball++) await next(CAUGHT);
    },
    [
      ...[...CLAIM, ...BALL, "Innings updateOne", "Commentary insertOne"],
      ...["Innings insertOne", "Match updateOne", LAST],
    ],
    SCORES,
  ],
  "the end of the match": [
    async () => {
      await play(CAUGHT);
      for (let ball = 2; ball <= 19; ball++) await next(CAUGHT);
    },
    [...CLAIM, ...BALL, "Innings updateOne", "Commentary insertOne", "Match updateOne", LAST],
    SCORES,
  ],
  "the next match": [
    async () => {
      await play(CAUGHT);
      for (let ball = 2; ball <= 20; ball++) await next(CAUGHT);
    },
    [...CLAIM, ...NEW_MATCH.slice(1)],
    ["Match findOne", ...SCORES, ...START_CHECKS],
  ],
};

for (const [name, [reach, expected, reads]] of Object.entries(TURNS)) {
  test(`one transaction for ${name}: a failure at any step saves nothing`, async (t) => {
    setUp();
    await reach();
    db.now += TURN_EVERY;
    const before = copy();
    const { turn } = simulation();

    for (let step = 1; step <= expected.length; step++) {
      const steps = watchWrites(t, step, () => new Error("The disk is full"));
      await assert.rejects(play(CAUGHT), /The disk is full/, expected[step - 1]);
      assert.deepEqual(steps, expected.slice(0, step));
      assert.deepEqual(copy(), before, `Something was saved before ${expected[step - 1]}`);
      t.mock.restoreAll();
    }
    db.transactions.failCommits.push(serverError("The commit failed"));
    await assert.rejects(play(CAUGHT), /The commit failed/);
    assert.deepEqual(copy(), before);

    // The next turn then continues as if nothing had happened.
    const operations = Object.values(db.queries).map(({ sessions }) => sessions.length);
    db.transactions.length = 0;
    const steps = watchWrites(t);
    const result = await play(CAUGHT);
    t.mock.restoreAll();
    assert.deepEqual(steps, expected);
    assert.equal(steps.at(-1), LAST, "The schedule must be the last write");
    assert.equal(result.turn, turn + 1);
    assert.deepEqual([...db.transactions], ["start", "commit", "end"]);
    // Every step, including each read, belonged to that transaction.
    const session = db.transactions.sessions.at(-1);
    Object.values(db.queries).forEach(({ sessions }, index) => {
      assert.ok(sessions.slice(operations[index]).every((used) => used === session));
    });
    for (const match of db.docs.Match) checkMatch(match);
  });

  test(`a conflict at any step of ${name} saves one ball, with a new time`, async (t) => {
    for (let step = 1; step <= expected.length; step++) {
      setUp();
      await reach();
      db.now += TURN_EVERY;
      const { turn } = simulation();
      const balls = db.docs.Delivery.length;
      const steps = watchWrites(t, step, () => {
        db.now += 700; // the first attempt took some time
        return labelled(TRANSIENT);
      });
      const result = await play(CAUGHT);
      t.mock.restoreAll();
      assert.deepEqual(steps, [...expected.slice(0, step), ...expected]);
      assert.deepEqual([simulation().turn, db.docs.Delivery.length], [turn + 1, balls + 1]);
      assert.equal(result.turn, turn + 1);
      assert.equal(simulation().nextBallAt.getTime(), db.now + TURN_EVERY);
      for (const match of db.docs.Match) checkMatch(match);
    }
  });

  test(`a failed read during ${name} saves nothing, and a conflict saves one ball`, async (t) => {
    for (let step = 1; step <= reads.length; step++) {
      setUp();
      await reach();
      db.now += TURN_EVERY;
      const before = copy();
      const failed = watchReads(t, step, () => new Error("The disk cannot be read"));
      await assert.rejects(play(CAUGHT), /The disk cannot be read/, reads[step - 1]);
      t.mock.restoreAll();
      assert.deepEqual(failed, reads.slice(0, step));
      assert.deepEqual(copy(), before);

      const balls = db.docs.Delivery.length;
      const steps = watchReads(t, step, () => labelled(TRANSIENT));
      const result = await play(CAUGHT);
      t.mock.restoreAll();
      assert.deepEqual(steps, [...reads.slice(0, step), ...reads]);
      assert.equal(result.turn, before.Simulation[0].turn + 1);
      assert.equal(db.docs.Delivery.length, balls + 1);
      for (const match of db.docs.Match) checkMatch(match);
    }
  });
}

test("if the check of a turn that is not due fails, nothing is saved", async (t) => {
  setUp();
  await play();
  const before = copy();
  const steps = watchReads(t, 1, () => new Error("The disk cannot be read"));
  await assert.rejects(play(), /The disk cannot be read/);
  assert.deepEqual(steps, ["Simulation findOne"]);
  assert.deepEqual(copy(), before);
});

test("each attempt makes a new ball, with new random numbers and IDs", async (t) => {
  setUp();
  await play();
  const attempts = { Delivery: [], Commentary: [] };
  for (const Model of [Delivery, Commentary]) {
    const insertOne = Model.collection.insertOne;
    t.mock.method(Model.collection, "insertOne", async (doc, options) => {
      attempts[Model.modelName].push(doc);
      return insertOne(doc, options);
    });
  }
  // One number for each attempt, as the over has a bowler already: 1 run, out, no run.
  const numbers = [0.5, 0.963, 0.1];
  db.transactions.failCommits.push(labelled(TRANSIENT), labelled(TRANSIENT));
  const result = await next(() => numbers.shift());
  assert.deepEqual(numbers, []);

  const { Delivery: balls, Commentary: texts } = attempts;
  assert.deepEqual(
    balls.map(({ runs, isWicket }) => [runs, isWicket]),
    [
      [1, false],
      [0, true],
      [0, false],
    ]
  );
  // Nothing was carried over: the place is the same each time, and the score has only
  // the last attempt's ball.
  assert.ok(balls.every(({ sequence, ballNumber }) => sequence === 2 && ballNumber === 2));
  for (const docs of [balls, texts]) {
    assert.equal(new Set(docs.map(({ _id }) => String(_id))).size, 3);
  }
  texts.forEach((item, index) => {
    assert.equal(String(item.delivery), String(balls[index]._id));
    assert.equal(item.text, balls[index].commentary);
  });
  assert.equal(new Set(texts.map((item) => item.text)).size, 3);
  assert.deepEqual([db.docs.Delivery.length, db.docs.Commentary.length], [2, 3]);
  assert.equal(result.delivery, String(balls[2]._id));
  assert.equal(String(db.docs.Delivery[1]._id), result.delivery);
  assert.equal(String(db.docs.Commentary[2]._id), String(texts[2]._id));
  const [innings] = db.docs.Innings;
  assert.deepEqual([innings.runs, innings.wickets, innings.balls], [1, 0, 2]);
});

test("a new match that is started again gets new IDs and a new toss", async (t) => {
  setUp();
  const matches = [];
  const insertOne = Match.collection.insertOne;
  t.mock.method(Match.collection, "insertOne", async (doc, options) => {
    matches.push(doc);
    return insertOne(doc, options);
  });
  // For each attempt: toss winner, toss decision, bowler and ball.
  const numbers = [0.1, 0.1, 0.5, 0.5, 0.9, 0.9, 0.5, 0.5];
  db.transactions.failCommits.push(labelled(TRANSIENT));
  const result = await play(() => numbers.shift());
  assert.deepEqual(numbers, []);
  const [first, second] = matches;
  assert.notEqual(String(first._id), String(second._id));
  assert.notEqual(String(first.tossWinner), String(second.tossWinner));
  assert.deepEqual([first.tossDecision, second.tossDecision], ["bat", "bowl"]);
  assert.equal(db.docs.Match.length, 1);
  assert.equal(result.match, String(second._id));
  assert.equal(stored(first._id).length, 0);
  checkMatch(db.docs.Match[0]);
});

test("a commit that must be repeated, or started again, saves one ball", async () => {
  const cases = [
    [TRANSIENT],
    [TRANSIENT, TRANSIENT],
    [UNKNOWN],
    [UNKNOWN, UNKNOWN, TRANSIENT],
  ];
  for (const labels of cases) {
    setUp();
    await play();
    db.transactions.failCommits.push(...labels.map(labelled));
    const result = await next();
    assert.deepEqual([result.turn, result.sequence], [2, 2], labels.join());
    assert.deepEqual([simulation().turn, db.docs.Delivery.length], [2, 2]);
    checkMatch(db.docs.Match[0]);
  }
});

test("if the answer to a commit is lost, the ball is not played again", async () => {
  setUp();
  await play();
  db.now += TURN_EVERY;
  // The commit works, but the program never hears about it.
  aroundNextCommit(async (commit) => {
    await commit();
    throw serverError("The connection was lost");
  });
  await assert.rejects(play(), /The connection was lost/);
  assert.deepEqual([simulation().turn, db.docs.Delivery.length], [2, 2]);

  assert.equal(await play(), null);
  assert.equal((await next()).sequence, 3);
  checkMatch(db.docs.Match[0]);
});

test("a simulator that loses its turn at the commit reports no ball", async () => {
  setUp();
  await play();
  db.now += TURN_EVERY;
  let other;
  db.transactions.failCommits.push(labelled(TRANSIENT));
  aroundNextCommit(async (commit) => {
    try {
      await commit();
    } finally {
      other = await play(); // another simulator is faster than the second attempt
    }
  });
  assert.equal(await play(), null);
  assert.deepEqual([other.turn, simulation().turn, db.docs.Delivery.length], [2, 2, 2]);
});

// ---- Which match ----

test("a deleted match is replaced, and what is left of it is kept", async () => {
  setUp();
  for (let ball = 0; ball < 5; ball++) await next();
  const [deleted] = db.docs.Match.splice(0, 1);
  const leftovers = stored(deleted._id);
  assert.equal(leftovers.length, 1 + 5 * 2 + 1); // innings, balls with texts, toss
  const result = await next();
  assert.deepEqual([result.isNewMatch, result.sequence], [true, 1]);
  assert.notEqual(result.match, String(deleted._id));
  assert.equal(String(simulation().match), result.match);
  assert.equal(db.docs.Match.length, 1);
  assert.deepEqual(stored(deleted._id), leftovers);
  checkMatch(db.docs.Match[0]);
});

test("a match deleted during the turn is replaced by one complete new match", async (t) => {
  setUp();
  await play();
  const [{ _id }] = db.docs.Match;
  const claim = Simulation.collection.findOneAndUpdate;
  let deletions = 0;
  t.mock.method(Simulation.collection, "findOneAndUpdate", async (...args) => {
    const claimed = await claim(...args);
    if (deletions++ === 0) await Match.collection.deleteOne({ _id });
    return claimed;
  });
  db.transactions.length = 0;
  const result = await next();
  assert.deepEqual([...db.transactions], ["start", "abort", "start", "commit", "end"]);
  assert.equal(result.isNewMatch, true);
  assert.deepEqual([simulation().turn, db.docs.Match.length], [2, 1]);
  assert.equal(String(simulation().match), String(db.docs.Match[0]._id));
  assert.notEqual(String(db.docs.Match[0]._id), String(_id));
  checkMatch(db.docs.Match[0]);

  // Later in the turn, the match cannot be deleted by somebody else.
  t.mock.restoreAll();
  const insertOne = Delivery.collection.insertOne;
  t.mock.method(Delivery.collection, "insertOne", async (...args) => {
    const [match] = db.docs.Match;
    await assert.rejects(Match.collection.deleteOne({ _id: match._id }), /WriteConflict/);
    return insertOne(...args);
  });
  assert.equal((await next()).sequence, 2);
});

// ---- Damage ----

// Checks that a turn stops with this message, twice, and saves nothing. The message must be
// exactly the one that a check of only the full records gives.
const stops = async (message, label) => {
  db.now += TURN_EVERY;
  const before = copy();
  const messages = new Set();
  for (const turn of [play, play, playFull]) {
    const error = await turn().then(
      () => assert.fail(`${label}: the turn did not stop`),
      (reason) => reason
    );
    assert.ok(error instanceof SimulatorError, `${label}: ${error.stack}`);
    assert.match(error.message, message, label);
    assert.deepEqual(copy(), before, `${label}: something was saved`);
    messages.add(error.message);
  }
  assert.equal(messages.size, 1, `${label}: ${[...messages].join(" / ")}`);
};

test("damaged scores stop the simulator, and nothing is saved or repaired", async () => {
  const last = (list) => list.at(-1);
  const changes = {
    "more runs": ({ innings }) => (innings.runs += 1),
    "fewer wickets": ({ innings }) => (innings.wickets = 10),
    "wrong balls": ({ innings }) => (innings.balls += 1),
    "wrong overs": ({ innings }) => (innings.overs = 9.1),
    "wrong extras": ({ innings }) => (innings.extras = { ...innings.extras, wides: 7 }),
    "batters exchanged": ({ innings }) =>
      ([innings.striker, innings.nonStriker] = [innings.nonStriker, innings.striker]),
    "wrong bowler": ({ innings }) => (innings.bowler = innings.bowlers.at(-1)),
    "wrong free hit": ({ innings }) => (innings.freeHit = !innings.freeHit),
    "innings already over": ({ innings }) => (innings.status = "completed"),
    "a different batting order": ({ innings }) => innings.battingOrder.reverse(),
    "an unknown bowler": ({ innings }) => (innings.bowlers[5] = newId()),
    "an unknown team": ({ innings }) => (innings.battingTeam = newId()),
    "no innings": ({ docs }) => docs.Innings.pop(),
    "last ball missing": ({ docs }) => docs.Delivery.pop(),
    "middle ball missing": ({ docs }) => docs.Delivery.splice(docs.Delivery.length - 3, 1),
    "ball with other runs": ({ docs }) => (last(docs.Delivery).runs += 1),
    "ball by another batter": ({ docs }) => {
      const ball = last(docs.Delivery);
      [ball.batter, ball.nonStriker] = [ball.nonStriker, ball.batter];
    },
    "ball by another bowler": ({ docs, innings }) =>
      (last(docs.Delivery).bowler = innings.bowlers.at(-1)),
    "ball with another number": ({ docs }) => (last(docs.Delivery).ballNumber = 6),
    "ball without a field": ({ docs }) => delete last(docs.Delivery).isLegalDelivery,
    "ball without dismissedPlayer": ({ docs }) => delete docs.Delivery[0].dismissedPlayer,
    "extra ball of an unknown innings": ({ docs }) =>
      docs.Delivery.push({ ...docs.Delivery[0], _id: newId(), innings: newId(), sequence: 900 }),
    "extra ball that was counted": ({ docs, match }) => {
      docs.Delivery.push({ ...docs.Delivery[0], _id: newId(), innings: newId(), sequence: 900 });
      match.deliveryCount += 1;
    },
    "impossible ball": ({ docs }) => (last(docs.Delivery).extraType = "wide"),
    "sequence with a gap": ({ docs }) => (last(docs.Delivery).sequence += 5),
    "count too high": ({ match }) => (match.deliveryCount += 1),
    "count too low": ({ match }) => (match.deliveryCount -= 1),
    "count missing": ({ match }) => delete match.deliveryCount,
    "count is null": ({ match }) => (match.deliveryCount = null),
    "unknown innings number": ({ match }) => (match.currentInnings = 3),
    "ball of an unknown innings": ({ docs }) => (last(docs.Delivery).innings = newId()),
    "wrong bowling team": ({ innings }) => (innings.bowlingTeam = innings.battingTeam),
    "runs as text": ({ innings }) => (innings.runs = String(innings.runs)),
    "no extras": ({ innings }) => delete innings.extras,
  };
  changes["batting order as text"] = ({ innings }) => (innings.battingOrder = "a list");
  for (const field of ["freeHit", "bowler", "balls", "status", "battingOrder"]) {
    changes[`innings without ${field}`] = ({ innings }) => delete innings[field];
  }
  const stages = {
    "first innings": async () => {
      for (let ball = 1; ball <= 15; ball++) await next(SINGLE);
    },
    "second innings": async () => {
      for (let ball = 1; ball <= 5; ball++) await next(SINGLE);
      await playUntil((result) => result.isInningsOver, CAUGHT);
      for (let ball = 1; ball <= 4; ball++) await next(ball === 1 ? SINGLE : CAUGHT);
    },
  };
  for (const [stage, reach] of Object.entries(stages)) {
    for (const [label, damage] of Object.entries(changes)) {
      setUp();
      await reach();
      const { docs } = db;
      const [match] = docs.Match;
      assert.equal(match.status, "live");
      damage({ docs, match, innings: docs.Innings.at(-1) });
      await stops(/^The (scores are damaged|match has a team)/, `${label}, ${stage}`);
    }
  }
});

test("damage to the first innings stops the second", async () => {
  const cases = {
    missing: ({ Innings }) => Innings.shift(),
    "not over": ({ Innings }) => (Innings[0].status = "in_progress"),
    "another target": ({ Innings }) => (Innings[0].runs += 1),
    "other extras": ({ Innings }) => (Innings[0].extras = { ...Innings[0].extras, byes: 1 }),
    "a ball missing": ({ Delivery }) => Delivery.splice(3, 1),
    "a ball changed": ({ Delivery }) => (Delivery[3].runs = 2),
    "an innings too many": ({ Innings }) => {
      const { battingTeam, bowlingTeam, battingOrder, bowlers } = Innings[0];
      const [striker, nonStriker] = battingOrder;
      const teams = { battingTeam, bowlingTeam, battingOrder, bowlers, striker, nonStriker };
      Innings.push({ ...Innings[1], ...teams, _id: newId(), inningsNumber: 3 });
    },
    "no second innings": ({ Innings, Match }) => {
      Innings.pop();
      Match[0].currentInnings = 1;
    },
    "the same team bats twice": ({ Innings: [first, second] }) => {
      for (const field of ["battingTeam", "bowlingTeam", "battingOrder", "bowlers"]) {
        second[field] = first[field];
      }
      [second.striker, second.nonStriker] = first.battingOrder;
    },
  };
  for (const [label, damage] of Object.entries(cases)) {
    setUp();
    for (let ball = 1; ball <= 5; ball++) await next(SINGLE);
    await playUntil((result) => result.isInningsOver, CAUGHT);
    damage(db.docs);
    await stops(/^The scores are damaged/, label);
  }
});

// ---- The short text and the full records ----

// This also fails if there are more demo players than the short text has characters for.
// With two more, every ball of the second innings would need the full records, and with
// three more, every ball of the match. That is correct, but a lot of traffic.
test("normal matches never need the full records", async (t) => {
  for (const seed of [1, 2]) {
    setUp();
    const steps = watchReads(t);
    const random = seeded(seed);
    const { sequence } = await playUntil((result) => result.isMatchOver, random);
    await next(random); // checks the finished match, and starts another
    t.mock.restoreAll();
    const reads = (name) => steps.filter((step) => step === name).length;
    assert.deepEqual([reads("Delivery aggregate"), reads("Delivery find")], [sequence, 0]);
  }
});

test("an unknown player in a ball is checked with the full records, and stops it", async (t) => {
  for (const field of ["batter", "nonStriker", "bowler", "dismissedPlayer"]) {
    for (const place of [0, 4]) {
      setUp();
      for (let ball = 1; ball <= 5; ball++) await next(CAUGHT);
      const ball = db.docs.Delivery[place];
      assert.ok(ball[field]);
      ball[field] = newId();
      db.now += TURN_EVERY;
      const steps = watchReads(t);
      await assert.rejects(play(), SimulatorError);
      t.mock.restoreAll();
      assert.deepEqual(steps, FULL_SCORES, field);
      const number = new RegExp(`^The scores are damaged: delivery ${place + 1} (is|differs)`);
      await stops(number, `unknown ${field}`);
    }
  }
});

// MongoDB would read a text that begins with "$" as an instruction. "$innings" would then fit
// every ball, and a finished match with such damage would be replaced.
test("an innings ID that looks like an instruction stops the simulator", async () => {
  const firstInnings = async () => {
    for (let ball = 1; ball <= 5; ball++) await next(SINGLE);
  };
  const secondInnings = async () => {
    await firstInnings();
    await playUntil((result) => result.isInningsOver, CAUGHT);
    await next(CAUGHT);
  };
  const cases = [
    ["first innings", firstInnings, 0],
    ["second innings, first ID", secondInnings, 0],
    ["second innings, second ID", secondInnings, 1],
    ["finished match, first ID", finishMatch, 0],
    ["finished match, second ID", finishMatch, 1],
  ];
  for (const [stage, reach, index] of cases) {
    for (const id of ["$innings", "$$ROOT", "$$this", "$_id", "$missing", "$", "innings"]) {
      setUp();
      await reach();
      db.docs.Innings[index]._id = id;
      const matches = db.docs.Match.length;
      await stops(/^The scores are damaged/, `${stage}: ${id}`);
      assert.equal(db.docs.Match.length, matches);
    }
  }
});

// The short text has room for 6 digits. A match is never that long, so both sides of the
// limit are damage.
test("a sequence at the limit of the short text stops the simulator", async () => {
  for (const place of [0, 2, 4]) {
    for (const sequence of [999999, 1000000, 2 ** 31 - 1, 0, -1]) {
      setUp();
      for (let ball = 1; ball <= 5; ball++) await next(SINGLE);
      db.docs.Delivery[place].sequence = sequence;
      await stops(/^The scores are damaged: delivery \d is missing$/, `${place}: ${sequence}`);
    }
  }
});

test("with too many players for the short text, the full records are used", async (t) => {
  const path = require.resolve("../simulator/playTurn");
  const loaded = require.cache[path];
  const extraTeam = (size) => ({
    record: { _id: String(newId()) },
    players: Array.from({ length: size }, () => ({ _id: String(newId()), name: "Extra" })),
  });
  // In the second innings, one more player still has a character. Two more do not.
  const withoutShort = ["Innings find", ...FULL_SCORES.slice(-2)];
  for (const [size, expected] of [[1, SCORES], [2, withoutShort]]) {
    setUp();
    for (let ball = 1; ball <= 5; ball++) await next(SINGLE);
    await playUntil((result) => result.isInningsOver, CAUGHT);
    const { sequence } = await next(CAUGHT);
    DEMO_TEAMS.push(extraTeam(size));
    delete require.cache[path];
    try {
      const other = require(path);
      const turn = () => other.playTurn({ clock: () => db.now, random: SINGLE });
      db.now += TURN_EVERY;
      const steps = watchReads(t);
      assert.equal((await turn()).sequence, sequence + 1);
      t.mock.restoreAll();
      assert.deepEqual(steps, expected, `${size} more`);
      checkMatch(db.docs.Match[0]);

      // Damage is found as always.
      db.docs.Delivery[2].runs += 1;
      db.now += TURN_EVERY;
      const before = copy();
      await assert.rejects(turn(), { name: "SimulatorError", message: /^The scores are damaged/ });
      assert.deepEqual(copy(), before);
    } finally {
      t.mock.restoreAll();
      DEMO_TEAMS.pop();
      require.cache[path] = loaded;
    }
  }
});

test("any value in any field of a ball gives the same result as the full records", async () => {
  const FIELDS = [
    ...["_id", "match", "innings", "sequence", "overNumber", "ballNumber", "batter"],
    ...["nonStriker", "bowler", "runs", "extras", "extraType", "isWicket", "wicketType"],
    ...["dismissedPlayer", "isLegalDelivery", "commentary", "createdAt", "updatedAt", "__v"],
  ];
  const values = {
    ...{ missing: undefined, null: null, text: "x", "empty text": "", true: true, false: false },
    ...{ 0: 0, 1: 1, half: 0.5, negative: -1, 35: 35, 36: 36, large: 2 ** 40, wide: "wide" },
    ...{ caught: "caught", list: [1], date: new Date(0), "!": "!", ",": "," },
    ...{ "unknown ID": newId(), player: new mongoose.Types.ObjectId(DEMO_TEAMS[0].players[0]._id) },
  };
  const outcome = (turn) =>
    turn().then(
      ({ sequence }) => `saved ball ${sequence}`,
      (error) => `${error.name}: ${error.message}`
    );
  const results = { saved: 0, stopped: 0 };
  for (const field of FIELDS) {
    for (const [label, value] of Object.entries(values)) {
      const seen = [];
      for (const turn of [play, playFull]) {
        setUp();
        for (const random of [SINGLE, CAUGHT, SINGLE]) await next(random);
        const [, ball] = db.docs.Delivery;
        // A new field must be added to this list, and to the short text if it matters.
        assert.deepEqual(Object.keys(ball).sort(), [...FIELDS].sort());
        if (value === undefined) delete ball[field];
        else ball[field] = value;
        db.now += TURN_EVERY;
        const before = copy();
        seen.push(await outcome(turn));
        if (!seen.at(-1).startsWith("saved")) assert.deepEqual(copy(), before);
      }
      assert.equal(seen[0], seen[1], `${field}: ${label}`);
      assert.match(seen[0], /^(saved ball 4$|SimulatorError: The scores are damaged)/);
      results[seen[0].startsWith("saved") ? "saved" : "stopped"]++;
    }
  }
  assert.ok(results.saved > 0 && results.stopped > 0);
});

test("a match that is not a playable demo match is never touched", async () => {
  const cases = [
    [{ isDemo: false }, /not a demo/],
    [{ isDemo: undefined }, /not a demo/],
    [{ isDemo: false, status: "completed" }, /not a demo/],
    [{ status: "upcoming" }, /neither live nor completed/],
    [{ status: undefined }, /neither live nor completed/],
  ];
  for (const [change, message] of cases) {
    setUp();
    await play();
    Object.assign(db.docs.Match[0], change);
    await stops(message, JSON.stringify(change));
  }
});

// Plays a whole short match. The next turn would start a new one.
const finishMatch = async () => {
  for (let ball = 1; ball <= 5; ball++) await next(SINGLE);
  return playUntil((result) => result.isMatchOver, CAUGHT);
};

test("a match that was only marked as completed is not replaced", async () => {
  const endInnings = () => playUntil((result) => result.isInningsOver, CAUGHT);
  const stages = {
    "in the first innings": async () => {
      for (let ball = 1; ball <= 8; ball++) await next(SINGLE);
    },
    "at the innings break": endInnings,
    "in the second innings": async () => {
      for (let ball = 1; ball <= 5; ball++) await next(SINGLE);
      await endInnings();
      for (let ball = 1; ball <= 4; ball++) await next(CAUGHT);
    },
  };
  const changes = {
    "only the status": () => {},
    "also a result": ([match]) => (match.result = "Match tied"),
    "also every innings": ([match, ...allInnings]) => {
      Object.assign(match, { result: "Match tied", currentInnings: 2 });
      for (const innings of allInnings) innings.status = "completed";
    },
  };
  for (const [stage, reach] of Object.entries(stages)) {
    for (const [label, change] of Object.entries(changes)) {
      setUp();
      await reach();
      const [match] = db.docs.Match;
      match.status = "completed";
      change([match, ...db.docs.Innings]);
      await stops(/is damaged|are damaged/, `${label}, ${stage}`);
      assert.equal(db.docs.Match.length, 1);
    }
  }
});

test("a match marked as completed after one innings is not replaced", async () => {
  setUp();
  await playUntil((result) => result.isInningsOver, CAUGHT);
  // As if there had never been a second innings.
  db.docs.Innings.pop();
  Object.assign(db.docs.Match[0], { status: "completed", currentInnings: 1, result: "Match tied" });
  await stops(/is damaged: currentInnings/, "one innings");
});

test("a finished match with damaged records is not replaced", async () => {
  const cases = {
    "no result": ({ Match: [match] }) => delete match.result,
    "result is null": ({ Match: [match] }) => (match.result = null),
    "empty result": ({ Match: [match] }) => (match.result = ""),
    "another result": ({ Match: [match] }) => (match.result = "Match tied"),
    "currentInnings is 1": ({ Match: [match] }) => (match.currentInnings = 1),
    "no currentInnings": ({ Match: [match] }) => delete match.currentInnings,
    "no deliveryCount": ({ Match: [match] }) => delete match.deliveryCount,
    "deliveryCount too high": ({ Match: [match] }) => (match.deliveryCount += 1),
    "first innings not over": ({ Innings }) => (Innings[0].status = "in_progress"),
    "second innings not over": ({ Innings }) => (Innings[1].status = "in_progress"),
    "no second innings": ({ Innings }) => Innings.pop(),
    "no innings": ({ Innings }) => Innings.splice(0),
    "other runs": ({ Innings }) => (Innings[1].runs += 1),
    "last ball missing": ({ Delivery }) => Delivery.pop(),
    // Everything agrees, except that the chase is not over.
    "last ball never counted": ({ Match: [match], Innings, Delivery }) => {
      const ball = Delivery.pop();
      match.deliveryCount -= 1;
      const { batter, nonStriker, bowler } = ball;
      const { wickets, balls } = Innings[1];
      const overs = Number(`${Math.floor((balls - 1) / 6)}.${(balls - 1) % 6}`);
      const score = { wickets: wickets - 1, balls: balls - 1, overs, status: "in_progress" };
      Object.assign(Innings[1], { ...score, striker: batter, nonStriker, bowler });
    },
  };
  for (const [label, damage] of Object.entries(cases)) {
    setUp();
    await finishMatch();
    damage(db.docs);
    await stops(/is damaged|are damaged/, label);
    assert.equal(db.docs.Match.length, 1);
  }
  // Without damage, it is replaced.
  setUp();
  await finishMatch();
  assert.equal((await next()).isNewMatch, true);
});

test("missing or wrong fields of a match are never filled in", async () => {
  // Every field in the schema, so that a new one cannot be forgotten. The other tests
  // cover isDemo and status.
  const others = ["_id", "__v", "createdAt", "updatedAt", "isDemo", "status"];
  const fields = Object.keys(Match.schema.paths).filter((field) => !others.includes(field));
  assert.ok(fields.includes("isSimulated") && fields.includes("result"));
  const wrong = {
    format: "ODI",
    venue: "Another ground",
    startTime: "2027-01-01",
    team1: newId(),
    team2: newId(),
    tossWinner: newId(),
    tossDecision: "field",
    isSimulated: false,
    result: "Match tied",
  };
  const changes = [
    ...fields.map((field) => [`no ${field}`, (match) => delete match[field]]),
    ...fields.map((field) => [`${field} is null`, (match) => (match[field] = null)]),
    ...Object.entries(wrong).map(([field, value]) => [
      `wrong ${field}`,
      (match) => (match[field] = value),
    ]),
  ];
  const stages = {
    "an ordinary ball": () => next(CAUGHT),
    // The next ball ends an innings or the match, and so also saves the match.
    "the first innings' last ball": async () => {
      for (let ball = 1; ball <= 9; ball++) await next(CAUGHT);
    },
    "the match's last ball": async () => {
      for (let ball = 1; ball <= 19; ball++) await next(CAUGHT);
    },
    // An all-out tie would hide a wrong result, so this match has a winner.
    "a finished match": finishMatch,
  };
  for (const [stage, reach] of Object.entries(stages)) {
    for (const [label, change] of changes) {
      setUp();
      await reach();
      change(db.docs.Match[0]);
      await stops(/is damaged|are damaged/, `${label}, ${stage}`);
    }
  }
});

test("no new match is started while another demo match is live", async () => {
  const cases = {
    "no match": () => (simulation().match = null),
    "a missing match": () => (simulation().match = newId()),
    "a new simulation record": () => {
      Object.assign(simulation(), { match: null, turn: 0, nextBallAt: new Date(START) });
    },
  };
  for (const [label, change] of Object.entries(cases)) {
    setUp();
    for (let ball = 1; ball <= 5; ball++) await next();
    const [{ _id }] = db.docs.Match;
    const before = stored(_id);
    change();
    await stops(/Another demo match is still live/, label);
    assert.deepEqual(stored(_id), before);

    // A person can correct the record, and the match goes on.
    simulation().match = _id;
    assert.equal((await next()).sequence, 6, label);
  }

  // The same after a finished match.
  setUp();
  const { match } = await finishMatch();
  const [finished] = db.docs.Match;
  db.docs.Match.push({ ...finished, _id: newId(), status: "live", result: "" });
  await stops(/Another demo match is still live/, "after a finished match");
  assert.equal(String(simulation().match), match);

  // Matches that are not live demo matches do not matter.
  setUp();
  await finishMatch();
  const [old] = db.docs.Match;
  db.docs.Match.push({ ...old, _id: newId(), status: "live", isDemo: false });
  db.docs.Match.push({ ...old, _id: newId(), status: "live", isDemo: undefined });
  simulation().match = null;
  await assert.doesNotReject(next());
  assert.equal(db.docs.Match.length, 4);
});

test("a missing or damaged simulation record, team or player stops it", async () => {
  const cases = [
    [({ Simulation }) => Simulation.pop(), /There is no simulation record/],
    [({ Simulation }) => delete Simulation[0].nextBallAt, /nextBallAt is not a date/],
    [({ Simulation }) => (Simulation[0].nextBallAt = "2027-01-01"), /nextBallAt is not a date/],
    [({ Simulation }) => (Simulation[0].nextBallAt = new Date(NaN)), /nextBallAt is not a date/],
    [({ Simulation }) => delete Simulation[0].turn, /turn is wrong/],
    [({ Simulation }) => (Simulation[0].turn = null), /turn is wrong/],
    [({ Simulation }) => (Simulation[0].turn = -1), /turn is wrong/],
    [({ Simulation }) => (Simulation[0].turn = 1.5), /turn is wrong/],
    [({ Simulation }) => (Simulation[0].match = "a match"), /match is not an ID/],
    [({ Simulation }) => delete Simulation[0].match, /match is not an ID/],
    [({ Team }) => Team.pop(), /A demo team is missing/],
    [({ Player }) => Player.splice(7, 1), /A demo player is missing/],
  ];
  for (const [damage, message] of cases) {
    setUp();
    damage(db.docs);
    await stops(message, String(message));
  }
});

// ---- The pretend database ----

test("the pretend database is as strict as these tests need", async () => {
  setUp();
  const { collection } = Simulation;
  // MongoDB does not find a missing date when it is asked for an early one.
  simulation().nextBallAt = null;
  const due = { nextBallAt: { $lte: new Date(START) } };
  assert.equal(await collection.findOne(due), null);
  // Only the fields that were asked for are returned.
  const found = await collection.findOne({ _id: "demo" }, { projection: { turn: 1 } });
  assert.deepEqual(found, { _id: "demo", turn: 0 });
  // It refuses what it cannot do correctly.
  const unsupported = [{ $set: { "a.b": 1 } }, { $inc: { match: 1 } }, { $unset: { turn: 1 } }];
  for (const update of unsupported) {
    await assert.rejects(collection.updateOne({ _id: "demo" }, update), /does not support/);
  }

  const unsupportedReads = [
    [{ $match: {} }],
    [{ $match: { _id: "demo" } }, { $lookup: {} }],
    [{ $match: { _id: "demo" } }, { $project: { _id: 0, x: { $toUpper: "$_id" } } }],
    [{ $match: { _id: "demo" } }, { $project: { _id: 0, x: { $concat: ["a", "$turn"] } } }],
  ];
  const collation = { locale: "simple" };
  for (const pipeline of unsupportedReads) {
    const reading = collection.aggregate(pipeline, { collation });
    await assert.rejects(reading.toArray(), /this aggregation/);
  }
  // What looks like an instruction is only a text inside $literal.
  const texts = { _id: 0, read: "$turn", literal: { $literal: ["$turn"] } };
  const reading = [{ $match: { _id: "demo" } }, { $project: texts }];
  assert.deepEqual(await collection.aggregate(reading, { collation }).toArray(), [
    { read: 0, literal: ["$turn"] },
  ]);
  await assert.rejects(collection.aggregate(reading).toArray(), /this aggregation/);

  // Two transactions cannot both add a record with the same unique values.
  const match = newId();
  const add = (session) =>
    Innings.collection.insertOne({ _id: newId(), match, inningsNumber: 1 }, { session });
  const begin = async () => {
    const session = await mongoose.connection.startSession();
    session.startTransaction();
    return session;
  };
  const [one, two, three] = [await begin(), await begin(), await begin()];
  await add(one);
  await assert.rejects(add(two), /WriteConflict/); // the other one is still open
  await one.commitTransaction();
  await assert.rejects(add(three), /WriteConflict/); // saved after this one started
  for (const session of [two, three]) await session.abortTransaction();
  await assert.rejects(add(), { code: 11000 });
  assert.equal(db.docs.Innings.length, 1);
});

// ---- Text ----

test("the commentary describes each kind of ball", () => {
  const plain = { batter: "a", bowler: "z", runs: 0, extras: 0, extraType: null, isWicket: false };
  const nameOf = (id) => ({ a: "Ann", b: "Bo", z: "Zed" })[id];
  const out = (wicketType, dismissedPlayer = "a") => {
    return { isWicket: true, wicketType, dismissedPlayer };
  };
  const cases = [
    [{}, "no run.", "normal"],
    [{ runs: 1 }, "1 run.", "normal"],
    [{ runs: 3 }, "3 runs.", "normal"],
    [{ runs: 4 }, "FOUR.", "boundary"],
    [{ runs: 6 }, "SIX.", "six"],
    [{ extras: 1, extraType: "wide" }, "wide.", "wide"],
    [{ extras: 5, extraType: "wide" }, "wide, 5 runs in all.", "wide"],
    [{ extras: 1, extraType: "noBall" }, "no-ball.", "noBall"],
    [{ runs: 6, extras: 1, extraType: "noBall" }, "no-ball, SIX.", "noBall"],
    [{ extras: 1, extraType: "bye" }, "1 bye.", "normal"],
    [{ extras: 2, extraType: "legBye" }, "2 leg byes.", "normal"],
    [out("bowled"), "OUT! Ann is bowled.", "wicket"],
    [out("caught"), "OUT! Ann is caught.", "wicket"],
    [out("lbw"), "OUT! Ann is out leg before wicket.", "wicket"],
    [out("hitWicket"), "OUT! Ann is out hit wicket.", "wicket"],
    [{ ...out("runOut", "b"), runs: 1 }, "1 run. OUT! Bo is run out.", "wicket"],
    [{ ...out("stumped"), extras: 1, extraType: "wide" }, "wide. OUT! Ann is stumped.", "wicket"],
  ];
  const events = Commentary.schema.path("eventType").enumValues;
  for (const [change, expected, event] of cases) {
    const ball = { ...plain, ...change };
    assert.equal(text.ballText(ball, nameOf), `Zed to Ann: ${expected}`);
    assert.equal(text.ballEvent(ball), event);
    assert.ok(events.includes(event));
  }
  const score = (runs, wickets) => ({ runs, wickets });
  const result = (first, second) => text.resultText("X", score(first, 5), "Y", score(...second));
  assert.equal(result(150, [151, 9]), "Y won by 1 wicket");
  assert.equal(result(150, [149, 10]), "X won by 1 run");
  assert.equal(result(150, [150, 3]), "Match tied");
});
