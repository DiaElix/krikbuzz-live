const mongoose = require("mongoose");

// In order, so that neighbours in this list are the "adjacent" buckets.
const BUCKETS = ["0-5", "6-10", "11+"];
const wholeNumber = { validator: Number.isInteger, message: "Must be a whole number" };

// What one fan expects of one over.
const predictionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    match: { type: mongoose.Schema.Types.ObjectId, ref: "Match", required: true },
    isDemo: { type: Boolean, required: true }, // the match's, for the demo leaderboard
    innings: { type: Number, required: true, min: 1, max: 4, validate: wholeNumber },
    over: { type: Number, required: true, min: 0, validate: wholeNumber }, // the first is 0
    bucket: { type: String, enum: BUCKETS, required: true },

    // pending  saved, but not yet checked that the over had not started. Never scored.
    // open     accepted, and waits for the end of the over
    // scored   "points" and "overRuns" are final
    // void     the over was never bowled, because the innings ended before it
    status: { type: String, enum: ["pending", "open", "scored", "void"], default: "pending" },
    points: { type: Number, default: null },
    overRuns: { type: Number, default: null },
  },
  { timestamps: true, autoCreate: false, autoIndex: false } // see prepare()
);

// One prediction for each fan and over. MongoDB itself refuses a second one.
predictionSchema.index({ user: 1, match: 1, innings: 1, over: 1 }, { unique: true });
predictionSchema.index({ status: 1, match: 1 });

// Builds the indexes. Nothing may be saved before this, or a fan could predict twice.
let prepared = null;
predictionSchema.statics.prepare = function () {
  prepared ??= this.createIndexes().catch((error) => {
    prepared = null; // the next request tries again
    throw error;
  });
  return prepared;
};
predictionSchema.statics.BUCKETS = BUCKETS;

module.exports = mongoose.model("Prediction", predictionSchema);
