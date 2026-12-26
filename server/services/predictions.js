// The rules of the prediction game: which over is next, when it is locked, the points, and
// the leaderboard.
const mongoose = require("mongoose");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Prediction = require("../models/Prediction");
const User = require("../models/User");
const describeError = require("../utils/describeError");
const shownName = require("../utils/shownName");
const { DEMO } = require("./balls");

const { BUCKETS } = Prediction;
const BALLS_PER_OVER = 6;
const OVERS = 20;
const RIGHT = 10;
const ADJACENT = 3;
const BOARD_SIZE = 50;

const majority = (query) => query.readConcern("majority");

// ---- The next over ----

// "innings" is the newest innings of a match, or null. Returns { innings, over }, or null if
// no over can be predicted. Between two overs nobody is bowling, and then the coming over
// has not started. Otherwise it is the one after the over that is being bowled.
const nextOverOf = (innings) => {
  if (innings?.status !== "in_progress") return null;
  const { inningsNumber, balls, bowler } = innings;
  const over = Math.floor(balls / BALLS_PER_OVER) + (bowler ? 1 : 0);
  if (over < OVERS) return { innings: inningsNumber, over };
  // After the last over of the first innings comes the first one of the chase.
  return inningsNumber === 1 ? { innings: 2, over: 0 } : null;
};

// A ball changes its innings in the same transaction in which it is saved, so one read of
// the newest innings is enough.
const findNextOver = async (match) => {
  const query = Innings.findOne({ match })
    .sort({ inningsNumber: -1 })
    .select(["inningsNumber", "status", "balls", "bowler"]);
  return nextOverOf(await majority(query).lean());
};

// ---- Points ----

const bucketOf = (runs) => BUCKETS[runs <= 5 ? 0 : runs <= 10 ? 1 : 2];
const pointsFor = (bucket, runs) => {
  const distance = Math.abs(BUCKETS.indexOf(bucket) - BUCKETS.indexOf(bucketOf(runs)));
  return [RIGHT, ADJACENT, 0][distance];
};

// Scores one over if it has ended. Returns whether any prediction changed.
//
// EXACTLY ONCE: only an "open" prediction is changed, and in the same step it stops being
// open. So it does not matter how often, or on how many servers, this runs.
const settleOver = async ({ match, innings: inningsNumber, over }) => {
  const innings = await majority(
    Innings.findOne({ match, inningsNumber }).select(["status", "balls"])
  ).lean();
  const hasEnded =
    innings && (innings.status === "completed" || innings.balls >= (over + 1) * BALLS_PER_OVER);
  if (!hasEnded) return false;

  const [bowled] = await majority(
    Delivery.aggregate([
      { $match: { match, innings: innings._id, overNumber: over } },
      { $group: { _id: null, runs: { $sum: { $add: ["$runs", "$extras"] } } } },
    ])
  );
  const open = { match, innings: inningsNumber, over, status: "open" };
  if (!bowled) {
    const { modifiedCount } = await Prediction.updateMany(open, { $set: { status: "void" } });
    return modifiedCount > 0;
  }
  const { modifiedCount } = await Prediction.bulkWrite(
    BUCKETS.map((bucket) => ({
      updateMany: {
        filter: { ...open, bucket },
        update: {
          $set: {
            status: "scored",
            points: pointsFor(bucket, bowled.runs),
            overRuns: bowled.runs,
          },
        },
      },
    }))
  );
  return modifiedCount > 0;
};

// Scores every over that has ended and still has open predictions, also from before a
// restart. Returns the IDs of the matches whose leaderboard changed.
const settle = async () => {
  const overs = await Prediction.aggregate([
    { $match: { status: "open" } },
    { $group: { _id: { match: "$match", innings: "$innings", over: "$over" } } },
  ]);
  const changed = new Set();
  for (const { _id } of overs) {
    if (await settleOver(_id)) changed.add(String(_id.match));
  }
  return [...changed];
};

// ---- The leaderboard ----

// Added up from the scored predictions each time, so there is no second total that could be
// wrong. "demo" counts all demo matches together, because they follow each other at once.
const loadLeaderboard = async (id) => {
  const scope = id === DEMO ? { isDemo: true } : { match: new mongoose.Types.ObjectId(id) };
  const totals = await Prediction.aggregate([
    { $match: { ...scope, status: "scored" } },
    {
      $group: {
        _id: "$user",
        points: { $sum: "$points" },
        correctPredictions: { $sum: { $cond: [{ $eq: ["$points", RIGHT] }, 1, 0] } },
        predictions: { $sum: 1 },
      },
    },
    { $sort: { points: -1, correctPredictions: -1, predictions: 1, _id: 1 } },
    { $limit: BOARD_SIZE },
  ]);
  const users = await User.find({ _id: { $in: totals.map(({ _id }) => _id) } })
    .select("name")
    .lean();
  const names = new Map(users.map(({ _id, name }) => [String(_id), name]));
  return totals.map(({ _id, ...total }) => ({
    // Fans with equal points share a rank.
    rank: 1 + totals.findIndex(({ points }) => points === total.points),
    userId: String(_id),
    name: names.has(String(_id)) ? shownName(names.get(String(_id))) : "Former fan",
    ...total,
  }));
};

// Scores predictions after a ball, and sends the new leaderboards with "publish". It runs
// beside the simulator and never delays a ball. If it fails, the next ball starts it again.
const createSettler = ({ publish, logError = (line) => console.error(line) }) => {
  let isBusy = false;
  let isAsked = false;
  let isOver = false;
  let running = Promise.resolve();

  const run = async () => {
    isBusy = true;
    while (isAsked) {
      isAsked = false;
      try {
        const matches = await settle();
        if (matches.length === 0) continue;
        for (const id of [DEMO, ...matches]) {
          const leaderboard = await loadLeaderboard(id);
          publish(id, { type: "leaderboard", matchId: id, leaderboard });
        }
      } catch (error) {
        logError(`Predictions: not scored yet. ${describeError(error)}`);
      }
    }
    isBusy = false;
  };

  return {
    wake: () => {
      if (mongoose.connection.readyState !== 1) return; // without a database, nothing is due
      if (isOver) return;
      isAsked = true;
      if (!isBusy) running = run();
    },
    // Starts nothing more. The promise ends when the scoring that has begun is saved. Overs that
    // are left are scored after the next ball, by any server.
    stop: () => {
      isOver = true;
      isAsked = false;
      return running;
    },
  };
};

module.exports = {
  nextOverOf,
  findNextOver,
  pointsFor,
  settle,
  loadLeaderboard,
  createSettler,
};
