const AppError = require("../utils/AppError");
const Match = require("../models/Match");
const Prediction = require("../models/Prediction");
const { DEMO } = require("../services/balls");
const { findNextOver, loadLeaderboard } = require("../services/predictions");

const { BUCKETS } = Prediction;
const DUPLICATE_KEY = 11000; // MongoDB's error code for breaking a unique index
const PENDING_FOR = 10000; // after this, the request that left a pending one is over
const HISTORY = 10;

const publicPrediction = (prediction) => ({
  _id: prediction._id,
  matchId: prediction.match,
  innings: prediction.innings,
  over: prediction.over,
  bucket: prediction.bucket,
  status: prediction.status,
  points: prediction.points,
  overRuns: prediction.overRuns,
  createdAt: prediction.createdAt,
});

const readPrediction = (body) => {
  const { innings, over, bucket } = body ?? {};
  const errors = {};
  const isWhole = (value, min) => Number.isInteger(value) && value >= min;
  if (!isWhole(innings, 1)) errors.innings = "innings must be a whole number from 1";
  if (!isWhole(over, 0)) errors.over = "over must be a whole number, and the first over is 0";
  if (!BUCKETS.includes(bucket)) errors.bucket = `bucket must be one of: ${BUCKETS.join(", ")}`;
  if (Object.keys(errors).length > 0) throw new AppError(400, "Validation failed", errors);
  return { innings, over, bucket };
};

// Throws a 409 unless this is the next over at this moment.
const checkIsNext = async (match, { innings, over }) => {
  const next = await findNextOver(match);
  if (!next) throw new AppError(409, "There is no over to predict now");
  if (next.innings === innings && next.over === over) return;
  const isPast = innings < next.innings || (innings === next.innings && over < next.over);
  throw new AppError(
    409,
    isPast
      ? "Predictions for this over are locked, because it has started"
      : `Only the next over can be predicted: innings ${next.innings}, over ${next.over}`
  );
};

// Saves a prediction that is not accepted yet. A request that broke off can have left one
// behind, and that one is taken over.
const reserve = async (key, others) => {
  try {
    return await Prediction.create({ ...key, ...others });
  } catch (error) {
    if (error?.code !== DUPLICATE_KEY) throw error;
    const before = new Date(Date.now() - PENDING_FOR);
    const left = await Prediction.findOneAndUpdate(
      { ...key, status: "pending", createdAt: { $lt: before } },
      { $set: { ...others, createdAt: new Date() } },
      { returnDocument: "after", overwriteImmutable: true, timestamps: false }
    );
    if (!left) throw new AppError(409, "You have already predicted this over");
    return left;
  }
};

// THE LOCK: the prediction is saved first, and only then is the over checked again. If the
// over has not started at that time, the prediction was certainly saved before its first
// ball. Otherwise it is removed, and it was never counted, because it was still "pending".
// So no fan can use a ball that is just being saved, and no fan ever delays the simulator.
const submitPrediction = async (req, res) => {
  const { innings, over, bucket } = readPrediction(req.body);
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const match = await Match.findById(req.params.id).select("isDemo").lean();
  if (!match) throw new AppError(404, "Match not found");
  await checkIsNext(match._id, { innings, over });

  await Prediction.prepare();
  const key = { user: req.user._id, match: match._id, innings, over };
  const prediction = await reserve(key, { bucket, isDemo: match.isDemo === true });
  try {
    await checkIsNext(match._id, { innings, over });
  } catch (error) {
    await Prediction.deleteOne({ _id: prediction._id, status: "pending" });
    throw error;
  }
  await Prediction.updateOne(
    { _id: prediction._id, status: "pending" },
    { $set: { status: "open" } }
  );
  res.status(201).json({ prediction: { ...publicPrediction(prediction), status: "open" } });
};

// The fan's own latest predictions, newest first.
const listOwnPredictions = async (req, res) => {
  const { id } = req.params;
  const scope = id === DEMO ? { isDemo: true } : { match: id };
  const predictions = await Prediction.find({
    ...scope,
    user: req.user._id,
    status: { $ne: "pending" },
  })
    .sort({ createdAt: -1 })
    .limit(HISTORY)
    .lean();
  res.json({ predictions: predictions.map(publicPrediction) });
};

const getLeaderboard = async (req, res) => {
  const { id } = req.params;
  if (id !== DEMO && !(await Match.exists({ _id: id }))) {
    throw new AppError(404, "Match not found");
  }
  res.json({ leaderboard: await loadLeaderboard(id) });
};

module.exports = { submitPrediction, listOwnPredictions, getLeaderboard };
