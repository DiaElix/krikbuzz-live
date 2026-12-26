
const mongoose = require("mongoose");

const matchSchema = new mongoose.Schema(
  {
    team1: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Team",
      required: true,
    },

    team2: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Team",
      required: true,
    },

    format: {
      type: String,
      enum: { values: ["T20", "ODI", "Test"], message: "Format must be T20, ODI or Test" },
      required: true,
    },

    venue: {
      type: String,
      required: true,
      trim: true,
      maxlength: [150, "Venue must be at most 150 characters"],
    },

    startTime: {
      type: Date,
      required: true,
    },

    status: {
      type: String,
      enum: ["upcoming", "live", "completed"],
      default: "upcoming",
    },

    tossWinner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Team",
      default: null,
    },

    tossDecision: {
      type: String,
      enum: ["bat", "bowl"],
      default: null,
    },

    // 0 = not started. A Test match has up to 4 innings.
    currentInnings: {
      type: Number,
      default: 0,
      min: 0,
      max: 4,
      validate: { validator: Number.isInteger, message: "currentInnings must be a whole number" },
    },

    result: {
      type: String,
      default: "",
    },

    // True unless the match comes from a real live-data provider.
    // The app has no such provider yet, so matches are simulated by default.
    isSimulated: {
      type: Boolean,
      default: true,
    },

    // The fields below are set only by the simulator. Only new matches get a
    // default. Otherwise, editing a match saved before these fields existed would
    // also write them to it. In such a match, "missing" means 0 and false.

    // How many balls have been bowled in the whole match, including wides and
    // no-balls. The next delivery's sequence is one more. The simulator adds 1 for
    // every ball, which is also the write to the match that deleteMatch relies on.
    deliveryCount: {
      type: Number,
      default() {
        return this.isNew ? 0 : undefined;
      },
      min: 0,
      validate: { validator: Number.isInteger, message: "deliveryCount must be a whole number" },
    },

    // How many demo balls were bowled before this match. Only demo matches have it. Together
    // with a ball's sequence it gives "seq", which counts through all demo matches.
    seqOffset: {
      type: Number,
      min: 0,
      validate: { validator: Number.isInteger, message: "seqOffset must be a whole number" },
    },

    // True for matches played by the demo simulator.
    isDemo: {
      type: Boolean,
      default() {
        return this.isNew ? false : undefined;
      },
    },
  },
  { timestamps: true }
);

// Works for both a plain ObjectId and a populated document.
const idOf = (ref) => String(ref?._id ?? ref);

// Rules that compare several fields. They run on save() and create(),
// but not on updateOne() or findOneAndUpdate().
matchSchema.pre("validate", function () {
  if (this.team1 && this.team2 && idOf(this.team1) === idOf(this.team2)) {
    this.invalidate("team2", "A team cannot play against itself");
  }

  if (
    this.tossWinner &&
    ![idOf(this.team1), idOf(this.team2)].includes(idOf(this.tossWinner))
  ) {
    this.invalidate("tossWinner", "Toss winner must be one of the two teams");
  }
});

module.exports = mongoose.model("Match", matchSchema);
