
const mongoose = require("mongoose");

// The same rules for each kind of extra: a whole number, 0 or more.
const wholeCount = (label) => ({
  type: Number,
  default: 0,
  min: 0,
  validate: { validator: Number.isInteger, message: `${label} must be a whole number` },
});

const inningsSchema = new mongoose.Schema(
  {
    match: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Match",
      required: true,
    },

    battingTeam: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Team",
      required: true,
    },

    bowlingTeam: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Team",
      required: true,
    },

    inningsNumber: {
      type: Number,
      required: true,
      min: 1,
      max: 4,
      validate: { validator: Number.isInteger, message: "inningsNumber must be a whole number" },
    },

    runs: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: "runs must be a whole number" },
    },

    wickets: {
      type: Number,
      default: 0,
      min: 0,
      max: 10,
      validate: { validator: Number.isInteger, message: "wickets must be a whole number" },
    },

    overs: {
      type: Number,
      default: 0,
      min: 0,
    },

    balls: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: "balls must be a whole number" },
    },

    extras: {
      wides: wholeCount("wides"),
      noBalls: wholeCount("noBalls"),
      byes: wholeCount("byes"),
      legByes: wholeCount("legByes"),
    },

    status: {
      type: String,
      enum: ["in_progress", "completed"],
      default: "in_progress",
    },
  },
  { timestamps: true }
);

// Works for both a plain ObjectId and a populated document.
const idOf = (ref) => String(ref?._id ?? ref);

// Runs on save() and create(), but not on updateOne() or findOneAndUpdate().
inningsSchema.pre("validate", function () {
  if (
    this.battingTeam &&
    this.bowlingTeam &&
    idOf(this.battingTeam) === idOf(this.bowlingTeam)
  ) {
    this.invalidate("bowlingTeam", "Batting and bowling teams must be different");
  }
});

module.exports = mongoose.model("Innings", inningsSchema);
