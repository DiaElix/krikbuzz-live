// The live updates without a real database. Balls are played by the real playTurn.
// The servers here listen only on 127.0.0.1.
require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const net = require("node:net");
const { Duplex } = require("node:stream");
const express = require("express");
const mongoose = require("mongoose");
const { WebSocket } = require("ws");
const fakeCollection = require("./fakeCollection");
const { fakeTransactions } = fakeCollection;
const matchRoutes = require("../routes/matchRoutes");
const errorHandler = require("../middleware/errorHandler");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");
const Simulation = require("../models/Simulation");
const { DEMO_TEAMS } = require("../simulator/demoData");
const { playTurn } = require("../simulator/playTurn");
const { createFollower, MAX_BALLS } = require("../realtime/follower");
const { createLiveUpdates } = require("../realtime/socket");

const SECRET = "mongodb://admin:hunter22@secret-host.invalid:27017";
const NO_SECRETS = /hunter22|admin|secret-host|mongodb:/;

// ---- The pretend database ----

const MODELS = [Team, Player, Match, Innings, Delivery, Commentary, Simulation];
let docs;
let queries;
let transactions;
let reads; // the name and options of every read
let beforeRead; // called before every read, with how many there were before it
let playClock;

test.beforeEach(() => {
  docs = Object.fromEntries(MODELS.map(({ modelName }) => [modelName, []]));
  docs.Team = DEMO_TEAMS.map(({ record }) => ({ ...new Team(record).toObject(), __v: 0 }));
  docs.Player = DEMO_TEAMS.flatMap(({ players }) => players.map((p) => new Player(p).toObject()));
  docs.Simulation = [{ _id: "demo", match: null, nextBallAt: new Date(0), turn: 0 }];
  transactions = fakeTransactions();
  queries = {};
  reads = [];
  beforeRead = async () => {};
  // Far ahead, so that the next ball seems far away and a follower looks only every 5 s, or
  // when it is woken.
  playClock = Date.now() + 1e9;
  for (const Model of MODELS) {
    const name = Model.modelName;
    const uniqueKeys = Model.schema
      .indexes()
      .filter(([, { unique }]) => unique)
      .map(([key]) => Object.keys(key));
    queries[name] = fakeCollection(Model, docs[name], { uniqueKeys });
    for (const method of ["find", "findOne", "countDocuments"]) {
      const original = Model.collection[method];
      const read = async (filter, options) => {
        reads.push([name, options]);
        await beforeRead(reads.length);
        const result = await original(filter, options);
        return method === "find" ? result.toArray() : result;
      };
      Model.collection[method] =
        method === "find" ? (...args) => ({ toArray: () => read(...args) }) : read;
    }
  }
});

const RUNS = () => 0.5; // no wickets, so an innings has 120 balls
const CAUGHT = () => 0.963; // always a catch, so a match has only 20 balls
// Plays one ball after another. These reads are not counted.
const play = async (count = 1, random = RUNS) => {
  const [counted, hook] = [reads, beforeRead];
  reads = [];
  beforeRead = async () => {};
  try {
    for (let ball = 0; ball < count; ball++) {
      playClock += 3000;
      assert.ok(await playTurn({ clock: () => playClock, random }));
    }
  } finally {
    [reads, beforeRead] = [counted, hook];
  }
};
const writes = () => Object.values(queries).flatMap((list) => list.writes);

const settle = async () => {
  for (let step = 0; step < 60; step++) await new Promise((resolve) => setImmediate(resolve));
};
const until = async (condition, message = "It did not happen") => {
  const end = performance.now() + 5000;
  while (!condition()) {
    assert.ok(performance.now() < end, message);
    await new Promise((resolve) => setImmediate(resolve));
  }
};
// Fails instead of waiting for ever.
const ends = async (promise, message = "It did not end") => {
  let isOver = false;
  const over = () => {
    isOver = true;
  };
  promise.then(over, over);
  await until(() => isOver, message);
  return promise;
};

// ---- The follower ----

const build = (t) => {
  const events = [];
  const errors = [];
  const follower = createFollower({
    onEvent: (event) => events.push(event),
    logError: (line) => errors.push(line),
  });
  t.after(() => ends(follower.stop()));
  const look = async () => {
    follower.wake();
    await settle();
  };
  return { follower, events, errors, look };
};
const brief = ({ type, from, to, lastSequence }) =>
  type === "update" ? [from, to] : [type, lastSequence];
const demoId = () => String(docs.Simulation[0].match);

test("balls saved before the start are not sent, and each later one is sent once", async (t) => {
  await play(3);
  const { follower, events, errors, look } = build(t);
  await follower.start();
  assert.deepEqual(follower.position(), { matchId: demoId(), lastSequence: 3 });
  await look();
  assert.deepEqual(events, []);

  await play();
  await look();
  await look();
  assert.deepEqual(events.map(brief), [[4, 4]]);
  assert.deepEqual(follower.position(), { matchId: demoId(), lastSequence: 4 });
  const [event] = events;
  assert.equal(event.matchId, demoId());
  assert.deepEqual(event.deliveries.map(({ sequence }) => sequence), [4]);
  assert.deepEqual(event.commentary.map(({ sequence }) => sequence), [4]);
  assert.deepEqual([event.commentarySequence, event.scoreSequence], [4, 4]);
  assert.equal(event.score.lastSequence, 4);
  assert.deepEqual(errors, []);
});

test("one ball is read once, at one moment, and nothing is written", async (t) => {
  await play(3);
  const { follower, events, look } = build(t);
  await follower.start();
  await play();
  reads = [];
  transactions.length = 0;
  const written = writes().length;
  await look();
  assert.equal(events.length, 1);
  assert.equal(writes().length, written);
  // The one read outside the transaction sees only what cannot be undone any more.
  const [[first, options], ...others] = reads;
  assert.equal(first, "Simulation");
  assert.equal(options.readConcern.level, "majority");
  assert.deepEqual(
    others.map(([name]) => name),
    ["Match", "Delivery", "Commentary", "Match", "Team", "Team", "Innings", "Player"]
  );
  assert.equal(new Set(others.map(([, { session }]) => session)).size, 1);
  assert.ok(others[0][1].session);
  assert.deepEqual([...transactions], ["start", "commit", "end"]);
  assert.equal(transactions.options.readConcern.level, "snapshot");
  assert.equal(transactions.options.writeConcern.w, "majority");
});

test("a ball saved while a batch is read does not mix with it", async (t) => {
  await play(3);
  const { follower, events } = build(t);
  await follower.start();
  await play();
  // Before each read of the batch, one more ball is saved, and the follower is told.
  reads = [];
  beforeRead = async (count) => {
    if (count < 3 || count > 9) return;
    await play();
    follower.wake();
  };
  follower.wake();
  await until(() => follower.position().lastSequence === 11);
  assert.deepEqual(brief(events[0]), [4, 4]);
  for (const event of events) {
    assert.equal(event.scoreSequence, event.score.lastSequence);
    assert.equal(event.deliveries.at(-1).sequence, event.to);
    assert.equal(event.commentary.at(-1).sequence, event.commentarySequence);
  }
  const sent = events.flatMap(({ deliveries }) => deliveries.map(({ sequence }) => sequence));
  assert.deepEqual(sent, [4, 5, 6, 7, 8, 9, 10, 11]);
  // The runs of the score belong to the ball that scoreSequence names.
  for (const { score, scoreSequence } of events) {
    const runs = docs.Delivery.filter(({ sequence }) => sequence <= scoreSequence).reduce(
      (sum, ball) => sum + ball.runs + ball.extras,
      0
    );
    assert.equal(score.innings[0].runs, runs);
  }
});

test("a start before the first match sends everything from the toss on", async (t) => {
  const { follower, events, look } = build(t);
  await follower.start();
  assert.deepEqual(follower.position(), { matchId: null, lastSequence: 0 });
  await play();
  await look();
  assert.deepEqual(events.map(brief), [[1, 1]]);
  assert.deepEqual(events[0].commentary.map(({ sequence }) => sequence), [0, 1]);
});

test("a ball saved at any moment of the start is sent, or is in the position", async (t) => {
  for (let moment = 1; moment <= 2; moment++) {
    docs.Simulation[0].nextBallAt = new Date(0);
    await play();
    const before = docs.Delivery.length;
    const { follower, events, look } = build(t);
    reads = [];
    beforeRead = async (count) => {
      if (count === moment) await play();
    };
    await follower.start();
    assert.equal(reads.length, 2);
    beforeRead = async () => {};
    const { lastSequence } = follower.position();
    await look();
    const sent = events.flatMap(({ deliveries }) => deliveries.map(({ sequence }) => sequence));
    const expected = lastSequence === before ? [before + 1] : [];
    assert.deepEqual(sent, expected);
    assert.equal(follower.position().lastSequence, before + 1);
    await ends(follower.stop());
  }
});

test("a ball that is not committed, or is undone, is never sent", async (t) => {
  await play();
  const { follower, events, look } = build(t);
  await follower.start();

  // Undone
  const { MongoServerError } = mongoose.mongo;
  transactions.failCommits.push(new MongoServerError({ message: SECRET, code: 11600 }));
  await assert.rejects(play());
  await look();
  assert.deepEqual(events, []);

  // Held back just before the commit
  const { startSession } = mongoose.connection;
  let isWaiting = false;
  let release;
  mongoose.connection.startSession = async () => {
    mongoose.connection.startSession = startSession;
    const session = await startSession();
    const commit = session.commitTransaction;
    session.commitTransaction = async () => {
      isWaiting = true;
      await new Promise((resolve) => {
        release = resolve;
      });
      await commit();
    };
    return session;
  };
  const playing = play();
  await until(() => isWaiting);
  await look();
  assert.deepEqual(events, []);
  assert.equal(follower.position().lastSequence, 1);
  release();
  await playing;
  await look();
  assert.deepEqual(events.map(brief), [[2, 2]]);
});

const find = (name, sequence) => docs[name].find((doc) => doc.sequence === sequence);
const without = (name, sequence) => {
  const [doc] = docs[name].splice(docs[name].indexOf(find(name, sequence)), 1);
  return () => docs[name].push(doc);
};
const changed = (doc, values) => {
  const old = { ...doc };
  Object.assign(doc, values);
  return () => Object.assign(doc, old);
};
// What is damaged after balls 4 to 6 were saved. Each returns how to repair it.
const DAMAGE = {
  "a missing delivery": () => without("Delivery", 5),
  "a missing newest delivery": () => without("Delivery", 6),
  "a missing text": () => without("Commentary", 5),
  "an invalid text": () => changed(find("Commentary", 5), { text: null }),
  "a repeated ball": () => {
    docs.Delivery.push({ ...find("Delivery", 5), _id: new mongoose.Types.ObjectId() });
    return () => docs.Delivery.pop();
  },
  "a ball after the count": () => changed(docs.Match[0], { deliveryCount: 5 }),
  "a count that is a text": () => changed(docs.Match[0], { deliveryCount: "6" }),
  "a count that went back": () => changed(docs.Match[0], { deliveryCount: 2 }),
  "a missing match": () => {
    const [match] = docs.Match.splice(0, 1);
    return () => docs.Match.push(match);
  },
  "a missing simulation record": () => {
    const [simulation] = docs.Simulation.splice(0, 1);
    return () => docs.Simulation.push(simulation);
  },
};
for (const [name, damage] of Object.entries(DAMAGE)) {
  test(`${name} asks once for a resync, and nothing is skipped`, async (t) => {
    await play(3);
    const { follower, events, errors, look } = build(t);
    await follower.start();
    await play(3);
    const repair = damage();
    for (let time = 0; time < 3; time++) await look();
    assert.deepEqual(events, [{ type: "resync", matchId: playedId(), lastSequence: 3 }]);
    assert.equal(follower.position().lastSequence, 3);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^Live updates: waiting, and trying again\. the saved match is dam/);

    repair();
    await look();
    assert.deepEqual(events.slice(1).map(brief), [[4, 6]]);
    assert.equal(events[1].deliveries.length, 3);

    // A new problem is reported again.
    await play();
    const repairAgain = without("Delivery", 7);
    await look();
    assert.deepEqual(brief(events.at(-1)), ["resync", 6]);
    repairAgain();
  });
}
// The match is known even while the simulation record is missing.
const playedId = () => String(docs.Delivery[0].match);

test("a read that fails at any step moves nothing, and is tried again", async (t) => {
  await play(3);
  const { follower, events, errors, look } = build(t);
  await follower.start();
  for (let step = 1; step <= 9; step++) {
    await play();
    reads = [];
    events.length = 0;
    errors.length = 0;
    beforeRead = async (count) => {
      if (count !== step) return;
      throw new mongoose.mongo.MongoServerError({ message: SECRET, code: 13 });
    };
    const { lastSequence } = follower.position();
    await look();
    assert.equal(reads.length, step);
    // This is no gap, so nobody is asked to do anything.
    assert.deepEqual(events, []);
    assert.equal(follower.position().lastSequence, lastSequence);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /MongoServerError \(code 13\)/);
    assert.doesNotMatch(errors[0], NO_SECRETS);

    beforeRead = async () => {};
    await look();
    assert.deepEqual(events.map(brief), [[lastSequence + 1, lastSequence + 1]]);
  }

  // The same if everything was read, but the end of the transaction fails.
  await play();
  events.length = 0;
  const { MongoServerError } = mongoose.mongo;
  transactions.failCommits.push(new MongoServerError({ message: SECRET, code: 11600 }));
  await look();
  assert.deepEqual(events, []);
  assert.equal(follower.position().lastSequence, 12);
  await look();
  assert.deepEqual(events.map(brief), [[13, 13]]);
});

test("many missing balls come in several updates, with the newest score", async (t) => {
  await play();
  const { follower, events, look } = build(t);
  await follower.start();
  await play(2 * MAX_BALLS + 5);
  await look();
  assert.deepEqual(events.map(brief), [[2, 21], [22, 41], [42, 46]]);
  assert.deepEqual(events.map(({ scoreSequence }) => scoreSequence), [46, 46, 46]);
  assert.deepEqual(events.map(({ commentarySequence }) => commentarySequence), [21, 41, 46]);
});

test("the last balls of a match are sent before the next match", async (t) => {
  await play(18, CAUGHT);
  const { follower, events, look } = build(t);
  await follower.start();
  await play(3, CAUGHT);
  const [first, second] = docs.Match.map(({ _id }) => String(_id));
  await look();
  assert.deepEqual(events.map(brief), [[19, 20], [1, 1]]);
  assert.deepEqual(events.map(({ matchId }) => matchId), [first, second]);
  assert.deepEqual(events.map(({ score }) => score.match.status), ["completed", "live"]);
  assert.ok(events[0].commentary.some(({ eventType }) => eventType === "matchResult"));
  assert.deepEqual(follower.position(), { matchId: second, lastSequence: 1 });
});

test("a damaged end of the old match is reported, and does not hold up the new one", async (t) => {
  await play(18, CAUGHT);
  const { follower, events, errors, look } = build(t);
  await follower.start();
  await play(3, CAUGHT);
  docs.Delivery.splice(docs.Delivery.findIndex(({ sequence }) => sequence === 19), 1);
  await look();
  assert.deepEqual(events.map(brief), [["resync", 18], [1, 1]]);
  assert.equal(errors.length, 1);
});

test("a lost connection at the end of a match does not skip its last balls", async (t) => {
  await play(18, CAUGHT);
  const { follower, events, look } = build(t);
  await follower.start();
  await play(3, CAUGHT);
  reads = [];
  beforeRead = async (count) => {
    if (count === 3) throw new Error(SECRET);
  };
  await look();
  assert.deepEqual(events, []);
  beforeRead = async () => {};
  await look();
  assert.deepEqual(events.map(brief), [[19, 20], [1, 1]]);
});

test("whoever joins during a problem can ask for it, until the updates go on", async (t) => {
  await play(3);
  const { follower, look } = build(t);
  await follower.start();
  assert.equal(follower.problem(), null);
  await play();
  const repair = without("Delivery", 4);
  await look();
  const resync = { type: "resync", matchId: playedId(), lastSequence: 3 };
  assert.deepEqual(follower.problem(), resync);
  // A lost connection does not mean that the damage is repaired.
  beforeRead = async () => {
    throw new Error(SECRET);
  };
  await look();
  assert.deepEqual(follower.problem(), resync);
  beforeRead = async () => {};
  repair();
  await look();
  assert.equal(follower.problem(), null);
  assert.equal(follower.position().lastSequence, 4);
});

test("a problem that is repaired without a new ball is over too", async (t) => {
  await play(3);
  const { follower, events, look } = build(t);
  await follower.start();
  const [simulation] = docs.Simulation.splice(0, 1);
  await look();
  assert.deepEqual(events.map(brief), [["resync", 3]]);
  docs.Simulation.push(simulation);
  await look();
  assert.equal(follower.problem(), null);
  assert.equal(events.length, 1);
});

test("a second problem further on is told too", async (t) => {
  await play(3);
  const { follower, events, look } = build(t);
  await follower.start();
  await play(27);
  const repair = without("Delivery", 5);
  await look();
  repair();
  without("Delivery", 25); // in the second update
  await look();
  assert.deepEqual(events.map(brief), [["resync", 3], [4, 23], ["resync", 23]]);
  assert.equal(follower.problem().lastSequence, 23);
});

test("damage at the end of a match and in the next one is told for both", async (t) => {
  await play(18, CAUGHT);
  const { follower, events, look } = build(t);
  await follower.start();
  await play(3, CAUGHT);
  const [first, second] = docs.Match.map(({ _id }) => String(_id));
  docs.Delivery.splice(18, 3); // the last two balls, and the first of the next match
  await look();
  assert.deepEqual(events, [
    { type: "resync", matchId: first, lastSequence: 18 },
    { type: "resync", matchId: second, lastSequence: 0 },
  ]);
});

test("an error while passing on an update does not stop the next ones", async (t) => {
  await play();
  const passed = [];
  const errors = [];
  const follower = createFollower({
    onEvent: (event) => {
      passed.push(brief(event));
      throw new Error(SECRET);
    },
    logError: (line) => errors.push(line),
  });
  t.after(() => ends(follower.stop()));
  await follower.start();
  for (let ball = 0; ball < 2; ball++) {
    await play();
    follower.wake();
    await settle();
  }
  assert.deepEqual(passed, [[2, 2], [3, 3]]);
  assert.equal(errors.length, 2);
  assert.doesNotMatch(errors.join(), NO_SECRETS);
});

test("while the first read hangs, starting again and again adds no more reads", async (t) => {
  await play(2);
  const { follower, errors } = build(t);
  let release;
  beforeRead = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const starts = [];
  const stops = [];
  for (let time = 0; time < 5; time++) {
    starts.push(follower.start().then(() => "started", () => "failed"));
    await settle();
    stops.push(follower.stop());
  }
  const last = follower.start();
  await settle();
  assert.equal(reads.length, 1); // of the first one
  beforeRead = async () => {};
  release();
  await ends(last);
  await ends(Promise.all(stops));
  // The first one gives up after that read. The next ones never read, and the last one starts.
  assert.deepEqual(await ends(Promise.all(starts)), Array(5).fill("failed"));
  assert.equal(reads.length, 3);
  assert.equal(follower.position().lastSequence, 2);
  assert.deepEqual(errors, []);
});

test("a start that fails can be tried again", async (t) => {
  await play(2);
  const { follower, errors } = build(t);
  beforeRead = async () => {
    throw new Error(SECRET);
  };
  await assert.rejects(follower.start());
  await settle();
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0], NO_SECRETS);
  beforeRead = async () => {};
  await follower.start();
  assert.equal(follower.position().lastSequence, 2);
});

test("stopping waits for the read in progress, and sends nothing after it", async (t) => {
  await play();
  const { follower, events } = build(t);
  await follower.start();
  await play();
  let release;
  reads = [];
  beforeRead = async (count) => {
    if (count !== 3) return;
    await new Promise((resolve) => {
      release = resolve;
    });
  };
  follower.wake();
  await until(() => release);
  let isStopped = false;
  const stopping = follower.stop().then(() => {
    isStopped = true;
  });
  await settle();
  assert.equal(isStopped, false);
  release();
  await ends(stopping);
  assert.deepEqual(events, []);
  // Starting again begins at the newest ball.
  await follower.start();
  assert.equal(follower.position().lastSequence, 2);
});

test("the last look finds an unannounced ball, and nothing is sent after it", async (t) => {
  await play();
  const { follower, events } = build(t);
  await follower.start();
  await play(2);
  let isOver = false;
  follower.finish().then(() => {
    isOver = true;
  });
  await settle();
  assert.equal(isOver, true); // it did not wait for the next regular look
  assert.deepEqual(events.map(brief), [[2, 3]]);
  await play();
  follower.wake();
  await settle();
  assert.equal(events.length, 1);
});

test("the last look starts anew if another look is already running", async (t) => {
  await play();
  const { follower, events } = build(t);
  await follower.start();
  let release;
  reads = [];
  beforeRead = async (count) => {
    if (count !== 2) return;
    await new Promise((resolve) => {
      release = resolve;
    });
  };
  await play();
  follower.wake();
  await until(() => release); // this look has already seen the simulation record
  const finishing = follower.finish();
  await play();
  release();
  await ends(finishing);
  assert.equal(events.at(-1).to, 3);
  assert.equal(follower.position().lastSequence, 3);
});

test("a last look that fails is not tried again", async (t) => {
  await play();
  const { follower, events } = build(t);
  await follower.start();
  await play();
  reads = [];
  beforeRead = async () => {
    throw new Error(SECRET);
  };
  await ends(follower.finish());
  assert.equal(reads.length, 1);
  assert.deepEqual(events, []);
  assert.equal(follower.position().lastSequence, 1);
});

// A clock that moves only when the test says so.
const useClock = (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  playClock = Date.now();
};
const advance = async (t, wait) => {
  for (let done = 0; done < wait; done += 100) {
    t.mock.timers.tick(100);
    await settle();
  }
};

// In one process. Two real server processes need a real database.
test("two independent followers without any signal each send every ball once", async (t) => {
  useClock(t);
  await play(2);
  const both = [build(t), build(t)];
  for (const { follower } of both) await follower.start();
  // play() moves its own clock by 3 s for each ball, so the time does the same.
  await advance(t, 6000);
  for (let ball = 0; ball < 5; ball++) {
    await advance(t, 3000);
    await play();
  }
  await advance(t, 3000);
  for (const { events, errors } of both) {
    assert.deepEqual(events.map(brief), [[3, 3], [4, 4], [5, 5], [6, 6], [7, 7]]);
    assert.deepEqual(errors, []);
  }
});

test("a quiet match is looked at every 10 s, and a broken one at most every 30 s", async (t) => {
  useClock(t);
  await play();
  const { follower, events, errors } = build(t);
  await follower.start();
  await advance(t, 60000); // no new ball
  reads = [];
  await advance(t, 60000);
  assert.equal(reads.length, 6);

  beforeRead = async () => {
    throw new Error(SECRET);
  };
  await advance(t, 120000);
  reads = [];
  await advance(t, 60000);
  assert.equal(reads.length, 2);
  assert.equal(errors.length, 1);
  assert.deepEqual(events, []);

  beforeRead = async () => {};
  await play();
  await advance(t, 30000);
  assert.deepEqual(events.map(brief), [[2, 2]]);
});

// ---- The connections ----

// A follower that does only what the test says.
const pretendFollower = () => {
  const position = { matchId: "a".repeat(24), lastSequence: 7 };
  const own = { starts: 0, stops: 0, wakes: 0, position, start: async () => {} };
  own.follow = ({ onEvent }) => {
    own.send = onEvent;
    return {
      start: () => {
        own.starts++;
        return own.start();
      },
      position: () => own.position,
      problem: () => null,
      wake: () => own.wakes++,
      finish: async () => own.finish?.(),
      stop: async () => {
        own.stops++;
      },
    };
  };
  return own;
};

// The REST API and the live updates on one server, as they will be in server.js.
const serve = async (t, options = {}) => {
  const app = express();
  app.use("/api/matches", matchRoutes);
  app.use(errorHandler);
  const errors = [];
  const live = createLiveUpdates({ logError: (line) => errors.push(line), ...options });
  const server = http.createServer(app);
  const upgrades = []; // the server's side of each connection that asked for WebSocket
  server.on("upgrade", (req, socket) => upgrades.push(socket));
  server.on("upgrade", live.handleUpgrade);
  server.listen(0, "127.0.0.1"); // 0 = any free port
  await new Promise((resolve) => server.once("listening", resolve));
  const { address, port } = server.address();
  assert.equal(address, "127.0.0.1");
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.socket.terminate();
    await ends(live.close());
    server.closeAllConnections();
    await ends(new Promise((resolve) => server.close(resolve)));
  });

  const connect = async (clientOptions) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, clientOptions);
    const client = { socket, messages: [], closed: null };
    clients.push(client);
    socket.on("message", (data) => client.messages.push(JSON.parse(data)));
    socket.on("close", (code, reason) => {
      client.closed = [code, String(reason)];
    });
    client.send = (message) =>
      socket.send(typeof message === "object" ? JSON.stringify(message) : message);
    client.closes = async () => {
      await until(() => client.closed, "The connection stayed open");
      return client.closed;
    };
    client.gets = async (count) => {
      await until(() => client.messages.length >= count, `Got ${client.messages.length} messages`);
      return client.messages;
    };
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.on("error", () => {});
    return client;
  };
  const get = async (path) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/matches${path}`);
    return response.json();
  };
  return { live, server, port, upgrades, connect, get, errors };
};
const SUBSCRIBE = { type: "subscribe", match: "demo" };

test("all viewers get the same ball, which is read once and looks as in REST", async (t) => {
  await play(3);
  const { live, connect, get } = await serve(t);
  const clients = await Promise.all([1, 2, 3, 4, 5].map(() => connect()));
  for (const client of clients) {
    client.send(SUBSCRIBE);
    const [answer] = await client.gets(1);
    assert.deepEqual(answer, {
      type: "subscribed",
      matchId: demoId(),
      lastSequence: 3,
      missed: null,
    });
  }
  await play();
  reads = [];
  live.wake();
  for (const client of clients) await client.gets(2);
  await settle();
  assert.equal(reads.length, 9);
  const id = demoId();
  const { deliveries } = await get(`/${id}/deliveries?after=3`);
  const { commentary } = await get(`/${id}/commentary?after=3`);
  const update = {
    type: "update",
    matchId: id,
    from: 4,
    to: 4,
    deliveries,
    commentary,
    commentarySequence: 4,
    score: await get(`/${id}/score`),
    scoreSequence: 4,
  };
  assert.equal(deliveries.length, 1);
  for (const { messages } of clients) assert.deepEqual(messages.slice(1), [update]);
});

test("nothing is read without viewers, and a viewer who leaves stops nobody else", async (t) => {
  const follower = pretendFollower();
  const { connect } = await serve(t, { follow: follower.follow });
  const idle = await connect();
  assert.equal(follower.starts, 0);
  const [one, two] = [await connect(), await connect()];
  for (const client of [one, two]) {
    client.send(SUBSCRIBE);
    await client.gets(1);
  }
  one.socket.terminate();
  await one.closes();
  idle.socket.close();
  await idle.closes();
  await settle();
  assert.equal(follower.stops, 0);
  follower.send({ type: "update", from: 8 });
  await two.gets(2);
  two.socket.close();
  await until(() => follower.stops === 1);
});

test("a viewer who comes back is told exactly what it missed", async (t) => {
  const matchId = "a".repeat(24);
  const { connect } = await serve(t, { follow: pretendFollower().follow });
  const cases = [
    [{}, null],
    [{ matchId, after: 4 }, { from: 5, to: 7 }],
    [{ matchId: "A".repeat(24), after: 0 }, { from: 1, to: 7 }],
    [{ matchId, after: 7 }, null],
    [{ matchId, after: 9 }, null], // REST was newer than this server
    [{ matchId: "b".repeat(24), after: 100 }, { from: 1, to: 7 }], // another match
  ];
  for (const [fields, missed] of cases) {
    const client = await connect();
    client.send({ ...SUBSCRIBE, ...fields });
    const [answer] = await client.gets(1);
    assert.deepEqual(answer, { type: "subscribed", matchId, lastSequence: 7, missed });
  }
});

// Does what a page has to do, as described in realtime/socket.js. It repairs gaps by itself,
// so its balls do not show whether the server sent every one. checkSent() does.
const createPage = ({ connect, get }) => {
  const page = { matchId: null, balls: [], scoreSequence: 0 };
  const load = async (to) => {
    while (page.balls.length < to) {
      const after = page.balls.length;
      const { deliveries } = await get(`/${page.matchId}/deliveries?after=${after}&limit=2`);
      for (const { sequence } of deliveries) page.balls.push(sequence);
      assert.ok(deliveries.length > 0, "REST has a gap");
    }
  };
  const apply = async (message) => {
    if (message.type !== "update") return;
    const { matchId, from, deliveries } = message;
    if (matchId !== page.matchId) Object.assign(page, { matchId, balls: [] });
    await load(from - 1);
    for (const { sequence } of deliveries) {
      if (sequence > page.balls.length) page.balls.push(sequence);
    }
  };
  page.open = async () => {
    const client = await connect();
    const known = page.matchId ? { matchId: page.matchId, after: page.balls.length } : {};
    client.send({ ...SUBSCRIBE, ...known });
    const [{ type, matchId, lastSequence }] = await client.gets(1);
    assert.equal(type, "subscribed");
    if (matchId !== page.matchId) Object.assign(page, { matchId, balls: [] });
    await load(lastSequence);
    page.client = client;
    page.applied = 1;
  };
  // Applies what has arrived, in order, until it has this many balls.
  page.reaches = async (count) => {
    while (page.balls.length < count) {
      await page.client.gets(page.applied + 1);
      await apply(page.client.messages[page.applied++]);
    }
    for (const rest of page.client.messages.slice(page.applied)) await apply(rest);
    page.applied = page.client.messages.length;
  };
  return page;
};
const upTo = (count) => Array.from({ length: count }, (_, i) => i + 1);
// The server sent every ball after "lastSequence" once and in order, up to the ball "last".
const checkSent = ({ messages: [answer, ...others] }, last) => {
  const sent = others.flatMap(({ deliveries }) => deliveries.map(({ sequence }) => sequence));
  assert.deepEqual(sent, upTo(last).slice(answer.lastSequence));
};

test("a ball saved at any moment of a reconnection is sent once or is in REST", async (t) => {
  await play(3);
  const context = await serve(t);
  let total = 3;
  let moments = 0;
  for (let moment = 1; ; moment++) {
    assert.ok(moment < 50);
    const page = createPage(context);
    await page.open();
    page.client.socket.terminate();
    await page.client.closes();
    await play(3);
    total += 3;

    reads = [];
    let isPlayed = false;
    beforeRead = async (count) => {
      if (count !== moment) return;
      isPlayed = true;
      await play();
      context.live.wake();
    };
    await page.open();
    beforeRead = async () => {};
    if (isPlayed) {
      total++;
      moments++;
    }
    context.live.wake();
    await page.reaches(total);
    await play();
    total++;
    context.live.wake();
    await page.reaches(total);
    assert.deepEqual(page.balls, upTo(total));
    checkSent(page.client, total);
    page.client.socket.terminate();
    await page.client.closes();
    await settle();
    if (!isPlayed) break;
  }
  // Two reads for the start, and at least two for each page of REST.
  assert.ok(moments >= 6, `${moments} moments`);
});

test("another viewer keeps the updates running during a reconnection", async (t) => {
  await play(3);
  const context = await serve(t);
  const stays = createPage(context);
  const returns = createPage(context);
  await stays.open();
  await returns.open();
  returns.client.socket.terminate();
  await play(2);
  context.live.wake();
  await stays.reaches(5);
  // The next ball is saved but not sent yet, so REST is ahead of the live updates.
  await play();
  const { deliveries } = await context.get(`/${demoId()}/deliveries?after=3`);
  for (const { sequence } of deliveries) returns.balls.push(sequence);
  await returns.open();
  assert.deepEqual(returns.client.messages[0].missed, null);
  context.live.wake();
  await play();
  context.live.wake();
  for (const page of [stays, returns]) {
    await page.reaches(7);
    assert.deepEqual(page.balls, upTo(7));
    checkSent(page.client, 7);
  }
});

const INVALID = [
  ...["", "demo", "null", "[]", "1", "{", '"subscribe"', "{}"],
  { type: "subscribe" },
  { type: "publish", match: "demo" },
  { ...SUBSCRIBE, match: "a".repeat(24) },
  { ...SUBSCRIBE, token: "hunter22" },
  { ...SUBSCRIBE, matchId: "a".repeat(24), after: 1, token: "hunter22" },
  { ...SUBSCRIBE, after: 1 },
  { ...SUBSCRIBE, matchId: "a".repeat(24) },
  ...["1", 1.5, -1, 1000001, null, true, { $gt: 0 }].map((after) => ({
    ...SUBSCRIBE,
    matchId: "a".repeat(24),
    after,
  })),
  ...["a", 7, null, { $ne: null }, ["a".repeat(24)]].map((matchId) => ({
    ...SUBSCRIBE,
    matchId,
    after: 1,
  })),
  `{"type":"subscribe","match":"demo","__proto__":{"after":1}}`,
];
test("anything but a correct subscription gets one error and is closed", async (t) => {
  const follower = pretendFollower();
  const { connect, errors } = await serve(t, { follow: follower.follow });
  for (const message of INVALID) {
    const client = await connect();
    client.send(message);
    await client.gets(1);
    const refusal = { type: "error", code: "invalid_message" };
    assert.deepEqual(client.messages, [refusal], JSON.stringify(message));
    assert.deepEqual(await client.closes(), [1008, "invalid_message"]);
  }
  const binary = await connect();
  binary.socket.send(Buffer.from(JSON.stringify(SUBSCRIBE)));
  assert.equal((await binary.closes())[0], 1003);
  const large = await connect();
  large.send(JSON.stringify({ ...SUBSCRIBE, token: "x".repeat(1024) }));
  assert.equal((await large.closes())[0], 1009);
  assert.equal(follower.starts, 0);
  assert.deepEqual(errors, []);
});

test("a ball sent at the moment of subscribing comes right after the answer", async (t) => {
  const follower = pretendFollower();
  const { connect } = await serve(t, { follow: follower.follow });
  const { position } = follower;
  Object.defineProperty(follower, "position", {
    get: () => {
      // As soon as the hub's current step is over
      queueMicrotask(() => follower.send({ type: "update", from: 8 }));
      return position;
    },
  });
  const client = await connect();
  client.send(SUBSCRIBE);
  await client.gets(1);
  await isServed(client);
  follower.send({ type: "update", from: 9 });
  await isServed(client); // everything sent before its answer has arrived
  const order = client.messages.map(({ type, from }) => from ?? type);
  assert.deepEqual(order, ["subscribed", 8, 9]);
});

test("a viewer can subscribe only once", async (t) => {
  const { connect } = await serve(t, { follow: pretendFollower().follow });
  for (const waits of [true, false]) {
    const client = await connect();
    client.send(SUBSCRIBE);
    if (waits) await client.gets(1);
    client.send(SUBSCRIBE);
    await until(() => client.closed || client.messages.length === 2);
    assert.deepEqual(client.messages.at(-1), { type: "error", code: "already_subscribed" });
    assert.deepEqual(await client.closes(), [1008, "already_subscribed"]);
  }
});

// Whether the server still answers this viewer. Otherwise it has closed the connection.
let question = 0;
const isServed = async (client) => {
  const text = String(++question); // the answer to an earlier ping does not count
  let isAnswered = false;
  client.socket.on("pong", (data) => {
    if (String(data) === text) isAnswered = true;
  });
  client.socket.ping(text, undefined, () => {});
  await until(() => isAnswered || client.closed);
  return isAnswered;
};

test("a viewer who does not subscribe within 10 s is sent away", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { connect } = await serve(t, { follow: pretendFollower().follow });
  const [silent, good] = [await connect(), await connect()];
  good.send(SUBSCRIBE);
  await good.gets(1);
  t.mock.timers.tick(9999);
  assert.equal(await isServed(silent), true);
  t.mock.timers.tick(1);
  assert.equal(await isServed(silent), false);
  assert.deepEqual(silent.closed, [1008, "subscribe_timeout"]);
  assert.equal(await isServed(good), true);
});

test("too many messages or pings close the connection", async (t) => {
  const { connect } = await serve(t, { follow: pretendFollower().follow });
  const client = await connect();
  client.send(SUBSCRIBE);
  await client.gets(1);
  for (let count = 0; count < 9; count++) assert.equal(await isServed(client), true);
  client.socket.ping();
  assert.equal(await isServed(client), false);
  assert.equal(client.closed[0], 1006);

  // Pings count together with messages.
  const other = await connect();
  for (let count = 0; count < 10; count++) assert.equal(await isServed(other), true);
  other.send(SUBSCRIBE);
  assert.deepEqual(await other.closes(), [1008, "too_many_messages"]);
});

const statusOf = async (port, path) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const status = new Promise((resolve) => {
    socket.once("unexpected-response", (req, res) => resolve(res.statusCode));
    socket.once("open", () => resolve("open"));
  });
  socket.on("error", () => {});
  const result = await ends(status);
  socket.terminate();
  return result;
};

test("only /ws accepts connections, and only up to the limit", async (t) => {
  const limits = { connections: 2 };
  const { port, connect } = await serve(t, { follow: pretendFollower().follow, limits });
  assert.equal(await statusOf(port, "/other"), 404);
  assert.equal(await statusOf(port, "/api/matches"), 404);
  const first = await connect();
  await connect();
  assert.equal(await statusOf(port, "/ws"), 503);
  first.socket.close();
  await first.closes();
  await settle();
  assert.equal(await statusOf(port, "/ws?x=1"), "open");
});

// Asks for WebSocket, and then never closes its own side.
const askRudely = async (t, port, path) => {
  const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  t.after(() => socket.destroy());
  const client = { socket, text: "", isEnded: false };
  socket.on("error", () => {});
  socket.on("data", (data) => {
    client.text += data;
  });
  socket.on("end", () => {
    client.isEnded = true;
  });
  const key = Buffer.alloc(16).toString("base64");
  const lines = [`GET ${path} HTTP/1.1`, "Host: x", "Connection: Upgrade", "Upgrade: websocket"];
  lines.push(`Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13", "", "");
  socket.write(lines.join("\r\n"));
  await until(() => client.text.includes("\r\n\r\n"));
  return client;
};

test("a refused connection is really closed, even if the other side keeps it open", async (t) => {
  // The time limit is never reached here, so only the sent answer can end a connection.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const limits = { connections: 0 };
  const { live, server, port, upgrades } = await serve(t, {
    follow: pretendFollower().follow,
    limits,
  });
  const countConnections = () =>
    new Promise((resolve) => server.getConnections((error, count) => resolve(count)));
  const refused = async (path, status) => {
    const client = await askRudely(t, port, path);
    assert.match(client.text, new RegExp(`^HTTP/1.1 ${status} `));
    await until(() => client.isEnded, "The client was not told about the end");
    await until(() => upgrades.at(-1).destroyed, "The server kept the connection");
    assert.equal(client.socket.destroyed, false);
  };
  for (let time = 0; time < 3; time++) {
    await refused("/other", 404);
    await refused("/ws", 503);
  }
  await ends(live.close());
  await refused("/ws", 503);
  assert.equal(upgrades.length, 7);
  await settle();
  assert.equal(await countConnections(), 0);
});

test("a refused connection is given up even if the answer cannot be sent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const live = createLiveUpdates({ follow: pretendFollower().follow });
  t.after(() => live.close());
  const req = Object.assign(new EventEmitter(), { url: "/other", method: "GET", headers: {} });
  const refuse = (write) => {
    // Without autoDestroy, nothing but our own code can end it.
    const options = { allowHalfOpen: true, autoDestroy: false, read() {}, write };
    const socket = new Duplex(options);
    live.handleUpgrade(req, socket, Buffer.alloc(0));
    return socket;
  };
  const failing = refuse((chunk, encoding, done) => done(new Error(SECRET)));
  await settle();
  assert.equal(failing.destroyed, true);

  const hanging = refuse(() => {});
  t.mock.timers.tick(999);
  await settle();
  assert.equal(hanging.destroyed, false);
  t.mock.timers.tick(1);
  assert.equal(hanging.destroyed, true);
});

test("a connection that no longer answers is ended, and others stay", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { connect } = await serve(t, { follow: pretendFollower().follow });
  const [dead, alive] = [await connect({ autoPong: false }), await connect()];
  for (const client of [dead, alive]) client.send(SUBSCRIBE);
  for (let time = 0; time < 3; time++) {
    t.mock.timers.tick(30000);
    // The answer to the server's ping arrives before this question.
    assert.equal(await isServed(alive), true);
    assert.equal(await isServed(dead), time === 0);
  }
  assert.equal(dead.closed[0], 1006);
});

// Lets the server's side of one connection fail when it sends an update.
const HOW_IT_FAILS = {
  "throws an error": () => {
    throw new Error(SECRET);
  },
  "reports an error": (text, done) => process.nextTick(done, new Error(SECRET)),
};
for (const [how, fail] of Object.entries(HOW_IT_FAILS)) {
  test(`if sending to one viewer ${how}, the others still get everything`, async (t) => {
    await play(3);
    const { live, connect, errors } = await serve(t);
    const { send } = WebSocket.prototype;
    let victim; // the first one that is answered, so the others come after it
    t.mock.method(WebSocket.prototype, "send", function (text, done) {
      if (String(text).startsWith('{"type":"subscribed"')) victim ??= this;
      if (this === victim && String(text).startsWith('{"type":"update"')) return fail(text, done);
      return send.call(this, text, done);
    });
    const clients = [await connect(), await connect(), await connect()];
    for (const client of clients) {
      client.send(SUBSCRIBE);
      await client.gets(1);
    }
    const [lost, ...others] = clients;
    for (let ball = 4; ball <= 5; ball++) {
      await play();
      live.wake();
      await settle();
      for (const client of others) {
        assert.equal(await isServed(client), true);
        checkSent(client, ball);
      }
    }
    assert.equal(await isServed(lost), false);
    assert.equal(lost.closed[0], 1006);
    assert.equal(lost.messages.length, 1);
    assert.deepEqual(errors, []);

    // It comes back, and is told what to load.
    const back = await connect();
    back.send({ ...SUBSCRIBE, matchId: demoId(), after: 3 });
    assert.deepEqual((await back.gets(1))[0].missed, { from: 4, to: 5 });
  });
}

test("a viewer who reads too slowly is ended, and does not delay the others", async (t) => {
  const follower = pretendFollower();
  const { server, connect } = await serve(t, { follow: follower.follow });
  const countConnections = () =>
    new Promise((resolve) => server.getConnections((error, count) => resolve(count)));
  const [slow, fast] = [await connect(), await connect()];
  for (const client of [slow, fast]) {
    client.send(SUBSCRIBE);
    await client.gets(1);
  }
  assert.equal(await countConnections(), 2);
  slow.socket.pause(); // it sends nothing either, so no other limit can end it
  let sent = 0;
  while (sent < 60 && (await countConnections()) === 2) {
    follower.send({ type: "update", number: sent, text: "x".repeat(500000) });
    sent++;
    await fast.gets(sent + 1);
  }
  assert.equal(await countConnections(), 1);
  const numbers = fast.messages.slice(1).map(({ number }) => number + 1);
  assert.deepEqual(numbers, upTo(sent));
  assert.equal(fast.closed, null);
});

test("if the match cannot be read, the viewer is told to try later", async (t) => {
  const { connect, errors } = await serve(t);
  beforeRead = async () => {
    throw new Error(SECRET);
  };
  const client = await connect();
  client.send(SUBSCRIBE);
  assert.deepEqual(await client.closes(), [1013, "unavailable"]);
  assert.deepEqual(client.messages, [{ type: "error", code: "unavailable" }]);
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0], NO_SECRETS);
  beforeRead = async () => {};
  await play();
  const next = await connect();
  next.send(SUBSCRIBE);
  assert.equal((await next.gets(1))[0].lastSequence, 1);
});

test("a viewer who joins during a lasting problem is told at once", async (t) => {
  await play(3);
  const { live, connect } = await serve(t);
  const first = await connect();
  first.send(SUBSCRIBE);
  await first.gets(1);
  await play(2);
  const repair = without("Delivery", 5);
  live.wake();
  await first.gets(2);
  const resync = { type: "resync", matchId: demoId(), lastSequence: 3 };
  assert.deepEqual(first.messages[1], resync);

  const joins = async () => {
    const client = await connect();
    client.send(SUBSCRIBE);
    await client.gets(1);
    await isServed(client);
    return client;
  };
  const second = await joins();
  assert.deepEqual(second.messages.map(brief), [["subscribed", 3], ["resync", 3]]);
  assert.deepEqual(second.messages[1], resync);
  assert.equal(first.messages.length, 2); // it is not told again

  repair();
  live.wake();
  for (const client of [first, second]) {
    await client.gets(3);
    assert.deepEqual(brief(client.messages[2]), [4, 5]);
  }
  const third = await joins();
  assert.deepEqual(third.messages.map(brief), [["subscribed", 5]]);
});

for (const end of ["succeeds", "fails"]) {
  test(`if the database needs over 10 s and then ${end}, nobody waits for it`, async (t) => {
    const unhandled = [];
    const note = (error) => unhandled.push(error);
    process.on("unhandledRejection", note);
    t.after(() => process.off("unhandledRejection", note));
    await play(2);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { connect } = await serve(t);
    let finish;
    beforeRead = () =>
      new Promise((resolve, reject) => {
        finish = end === "succeeds" ? resolve : () => reject(new Error(SECRET));
      });
    const early = await connect();
    early.send(SUBSCRIBE);
    await until(() => finish);
    t.mock.timers.tick(5000);
    const late = await connect(); // has 10 s of its own
    late.send(SUBSCRIBE);
    assert.equal(await isServed(late), true);

    t.mock.timers.tick(4999);
    assert.equal(await isServed(early), true);
    assert.deepEqual(early.messages, []);
    t.mock.timers.tick(1);
    assert.equal(await isServed(early), false);
    assert.deepEqual(early.closed, [1013, "unavailable"]);
    const refusal = [{ type: "error", code: "unavailable" }];
    assert.deepEqual(early.messages, refusal);
    assert.equal(reads.length, 1); // both wait for the same read
    assert.equal(await isServed(late), true);

    beforeRead = async () => {};
    finish();
    if (end === "succeeds") {
      await late.gets(1);
      assert.equal(await isServed(late), true);
      assert.deepEqual(late.messages.map(brief), [["subscribed", 2]]);
      t.mock.timers.tick(5000); // its time limit no longer counts
      assert.equal(await isServed(late), true);
    } else {
      assert.deepEqual(await late.closes(), [1013, "unavailable"]);
      assert.deepEqual(late.messages, refusal);
    }
    await settle();
    assert.deepEqual(early.messages, refusal);
    assert.deepEqual(unhandled, []);

    const next = await connect();
    next.send(SUBSCRIBE);
    assert.deepEqual((await next.gets(1)).map(brief), [["subscribed", 2]]);
  });
}

test("a database that answers after everybody has left disturbs nobody", async (t) => {
  await play(2);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { connect, errors } = await serve(t);
  let release;
  beforeRead = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const client = await connect();
  client.send(SUBSCRIBE);
  await until(() => release);
  t.mock.timers.tick(10000);
  assert.equal(await isServed(client), false);
  assert.deepEqual(client.closed, [1013, "unavailable"]);
  beforeRead = async () => {};
  release();
  await settle();
  const count = reads.length;
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(reads.length, count); // the match is not followed for nobody
  assert.equal(client.messages.length, 1);
  assert.deepEqual(errors, []);
});

test("closing ends all connections and accepts no new ones", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const follower = pretendFollower();
  const { live, port, upgrades, connect } = await serve(t, { follow: follower.follow });
  const [polite, waiting] = [await connect(), await connect()];
  polite.send(SUBSCRIBE);
  await polite.gets(1);
  await askRudely(t, port, "/ws"); // it is accepted, but will not answer the closing
  const rude = upgrades.at(-1);

  let isClosed = false;
  const closing = live.close().then(() => {
    isClosed = true;
  });
  assert.equal(await statusOf(port, "/ws"), 503);
  for (const client of [polite, waiting]) {
    assert.deepEqual(await client.closes(), [1001, "server_closing"]);
  }
  t.mock.timers.tick(799);
  await settle();
  assert.deepEqual([rude.destroyed, isClosed], [false, false]);
  t.mock.timers.tick(1);
  await ends(closing);
  assert.equal(rude.destroyed, true);
  follower.send({ type: "update" }); // reaches nobody, and does no harm
  assert.equal(polite.messages.length, 1);
});

test("after refuseNew(), only viewers who are there get updates", async (t) => {
  const follower = pretendFollower();
  const { live, port, connect } = await serve(t, { follow: follower.follow });
  const [viewer, late] = [await connect(), await connect()];
  viewer.send(SUBSCRIBE);
  await viewer.gets(1);
  live.refuseNew();
  assert.equal(await statusOf(port, "/ws"), 503);
  late.send(SUBSCRIBE);
  assert.equal(await isServed(late), true);
  assert.equal(follower.starts, 1); // the late one starts nothing
  follower.send({ type: "update", from: 8 });
  await viewer.gets(2);
  assert.equal(await isServed(late), true);
  assert.deepEqual(late.messages, []);
  await ends(live.close());
  for (const client of [viewer, late]) assert.equal((await client.closes())[0], 1001);
});

for (const step of ["finish", "abandon"]) {
  test(`a read that is still running after ${step}() sends nothing later`, async (t) => {
    await play();
    const { live, connect, errors } = await serve(t);
    const client = await connect();
    client.send(SUBSCRIBE);
    await client.gets(1);
    await play();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let release;
    reads = [];
    beforeRead = async (count) => {
      if (count !== 9) return; // everything but the last part is already read
      await new Promise((resolve) => {
        release = resolve;
      });
    };
    let isOver = false;
    if (step === "finish") {
      live.finish().then(() => {
        isOver = true;
      });
    } else {
      live.wake();
    }
    await until(() => release);
    if (step === "finish") {
      t.mock.timers.tick(799);
      await settle();
      assert.equal(isOver, false);
      t.mock.timers.tick(1);
      await settle();
      assert.equal(isOver, true);
    } else {
      live.abandon();
    }
    release();
    await settle();
    live.wake();
    await settle();
    assert.equal(await isServed(client), true);
    assert.deepEqual(client.messages.map(brief), [["subscribed", 1]]);
    assert.equal(reads.length, 9);
    assert.deepEqual(errors, []);
  });
}

test("a viewer who still waits for the start hears nothing after abandon()", async (t) => {
  await play();
  const { live, connect } = await serve(t);
  let release;
  beforeRead = async (count) => {
    if (count !== 1) return;
    await new Promise((resolve) => {
      release = resolve;
    });
  };
  const client = await connect();
  client.send(SUBSCRIBE);
  await until(() => release);
  live.refuseNew();
  live.abandon();
  release();
  await settle();
  assert.equal(await isServed(client), true);
  assert.deepEqual(client.messages, []);
  assert.equal(reads.length, 1);
  await ends(live.close());
  assert.equal((await client.closes())[0], 1001);
});

test("finish() waits until its update is accepted, but 0.2 s at most", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const isAccepted of [true, false]) {
    const follower = pretendFollower();
    follower.finish = () => follower.send({ type: "update", from: 8 });
    const { live, connect } = await serve(t, { follow: follower.follow });
    const client = await connect();
    client.send(SUBSCRIBE);
    await client.gets(1);
    let accept;
    const { send } = WebSocket.prototype;
    const mocked = t.mock.method(WebSocket.prototype, "send", function (text, done) {
      return send.call(this, text, () => {
        accept = done;
      });
    });
    let isOver = false;
    live.finish().then(() => {
      isOver = true;
    });
    await until(() => accept);
    t.mock.timers.tick(199);
    await settle();
    assert.equal(isOver, false);
    if (isAccepted) accept();
    else t.mock.timers.tick(1);
    await settle();
    assert.equal(isOver, true);
    assert.equal(follower.stops, 1);
    mocked.mock.restore();
  }
});

for (const moment of ["start", "read of a new ball"]) {
  test(`closing during the ${moment} leaves no database work behind`, async (t) => {
    await play(2);
    const { live, connect } = await serve(t);
    const client = await connect();
    if (moment !== "start") {
      client.send(SUBSCRIBE);
      await client.gets(1);
      await play();
    }
    let release;
    reads = [];
    beforeRead = async (count) => {
      if (count !== 2) return;
      await new Promise((resolve) => {
        release = resolve;
      });
    };
    if (moment === "start") client.send(SUBSCRIBE);
    else live.wake();
    await until(() => release);
    let isClosed = false;
    const closing = live.close().then(() => {
      isClosed = true;
    });
    await client.closes();
    await settle();
    assert.equal(isClosed, false);
    release();
    await ends(closing);
    // The ball that was being read is not sent. The viewer finds it with REST.
    assert.deepEqual(client.messages.map(brief), moment === "start" ? [] : [["subscribed", 2]]);
    const count = reads.length;
    await settle();
    assert.equal(reads.length, count);
  });
}
