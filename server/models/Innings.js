
const mongoose = require("mongoose");

// The same rules for each kind of extra: a whole number, 0 or more.
const wholeCount = (label) => ({
  type: Number,
  default: 0,
  min: 0,
  validate: { validator: Number.isInteger, message: `${label} must be a whole number` },
});

const TEAM_SIZE = 11;
const MIN_BOWLERS = 5; // a T20 innings has 20 overs, at most 4 for each bowler

const player = { type: mongoose.Schema.Types.ObjectId, ref: "Player" };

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

    // The fields below let the simulator continue after a restart, and tell the
    // scoreboard who is playing. Both lists are empty in an innings that was not made
    // by the simulator. They are saved with the innings, so that a later change to a
    // team or player cannot affect it.

    // All 11 batters, in the order they come in.
    battingOrder: [player],

    // Everyone in the other team who may bowl.
    bowlers: [player],

    // The two batters. After the last wicket nobody is left to come in, so one is null.
    striker: { ...player, default: null },
    nonStriker: { ...player, default: null },

    // Who is bowling this over, or null between overs.
    bowler: { ...player, default: null },

    // True if the next ball is a free hit.
    freeHit: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
    // The indexes below are built only by a command that asks first, never just by
    // starting the server.
    autoIndex: false,
  }
);

// A match cannot have two first innings, even if two simulators run at once.
inningsSchema.index({ match: 1, inningsNumber: 1 }, { unique: true });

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

  // Returns the IDs in a list. Returns null if the list was refused here, or was left
  // out when the innings was loaded, because then there is nothing to compare with.
  const idsIn = (field) => {
    const list = this[field];
    if (list === undefined) return this.isSelected(field) ? [] : null;
    if (list === null) {
      this.invalidate(field, `${field} must be a list of players`);
      return null;
    }
    if (list.some((entry) => entry === null || entry === undefined)) {
      this.invalidate(field, `${field} must not have empty places`);
      return null;
    }
    return list.map(idOf);
  };

  const batters = idsIn("battingOrder");
  const bowlers = idsIn("bowlers");
  const hasRepeats = (list) => new Set(list).size !== list.length;
  if (batters?.length > 0 || bowlers?.length > 0) {
    if (batters && (batters.length !== TEAM_SIZE || hasRepeats(batters))) {
      this.invalidate("battingOrder", `battingOrder must list ${TEAM_SIZE} different players`);
    }
    if (
      bowlers &&
      (bowlers.length < MIN_BOWLERS || bowlers.length > TEAM_SIZE || hasRepeats(bowlers))
    ) {
      this.invalidate(
        "bowlers",
        `bowlers must list ${MIN_BOWLERS} to ${TEAM_SIZE} different players`
      );
    }
    if (batters && bowlers?.some((id) => batters.includes(id))) {
      this.invalidate("bowlers", "A player cannot bat and bowl in the same innings");
    }
  }

  // Everyone who is playing now must be in the right list.
  const playing = { striker: batters, nonStriker: batters, bowler: bowlers };
  for (const [field, list] of Object.entries(playing)) {
    if (list && this[field] && !list.includes(idOf(this[field]))) {
      const listName = field === "bowler" ? "bowlers" : "battingOrder";
      this.invalidate(field, `${field} must be in ${listName}`);
    }
  }
  if (this.striker && this.nonStriker && idOf(this.striker) === idOf(this.nonStriker)) {
    this.invalidate("nonStriker", "striker and nonStriker must be different");
  }
  if (batters?.length > 0 && this.status === "in_progress") {
    for (const field of ["striker", "nonStriker"]) {
      if (!this[field]) this.invalidate(field, `${field} is required during an innings`);
    }
  }
});

module.exports = mongoose.model("Innings", inningsSchema);
