
const mongoose = require("mongoose");

const deliverySchema = new mongoose.Schema(
  {
    match: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Match",
      required: true,
    },

    innings: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Innings",
      required: true,
    },

    // The ball's place in the whole match: 1, 2, 3 and so on, through both innings.
    // Over and ball numbers cannot be used for this, because the ball after a wide or
    // no-ball has the same numbers again.
    sequence: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isInteger, message: "sequence must be a whole number" },
    },

    overNumber: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: "overNumber must be a whole number" },
    },

    ballNumber: {
      type: Number,
      required: true,
      min: 0,
      validate: { validator: Number.isInteger, message: "ballNumber must be a whole number" },
    },

    batter: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Player",
      required: true,
    },

    // The batter at the other end when the ball was bowled.
    nonStriker: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Player",
      required: true,
    },

    bowler: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Player",
      required: true,
    },

    runs: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: "runs must be a whole number" },
    },

    extras: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: "extras must be a whole number" },
    },

    extraType: {
      type: String,
      enum: ["wide", "noBall", "bye", "legBye", null],
      default: null,
    },

    isWicket: {
      type: Boolean,
      default: false,
    },

    wicketType: {
      type: String,
      enum: ["bowled", "caught", "lbw", "runOut", "stumped", "hitWicket", null],
      default: null,
    },

    dismissedPlayer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Player",
      default: null,
    },

    isLegalDelivery: {
      type: Boolean,
      default: true,
    },

    commentary: {
      type: String,
      default: "",
    },
  },
  {
    timestamps: true,
    // The index below is built only by a command that asks first, never just by
    // starting the server.
    autoIndex: false,
  }
);

// Stops the same ball from being saved twice. It also finds a match's deliveries in
// order.
deliverySchema.index({ match: 1, sequence: 1 }, { unique: true });

// Works for both a plain ObjectId and a populated document.
const idOf = (ref) => String(ref?._id ?? ref);

// Checks that related fields agree with each other.
// Runs on save() and create(), but not on updateOne() or findOneAndUpdate().
deliverySchema.pre("validate", function () {
  if (this.batter && this.nonStriker && idOf(this.batter) === idOf(this.nonStriker)) {
    this.invalidate("nonStriker", "batter and nonStriker must be different");
  }

  // Extra runs need a type, and a type needs extra runs.
  if (this.extras > 0 !== Boolean(this.extraType)) {
    this.invalidate("extraType", "extras and extraType must be set together");
  }

  // Wides and no-balls are bowled again, so they don't count towards the over.
  const mustRebowl = ["wide", "noBall"].includes(this.extraType);
  if (this.isLegalDelivery === mustRebowl) {
    this.invalidate(
      "isLegalDelivery",
      "isLegalDelivery must be false for wides and no-balls, and true otherwise"
    );
  }

  // A wicket needs its details, and the details need a wicket.
  for (const field of ["wicketType", "dismissedPlayer"]) {
    if (Boolean(this[field]) !== this.isWicket) {
      this.invalidate(field, `${field} must be set only when isWicket is true`);
    }
  }
});

module.exports = mongoose.model("Delivery", deliverySchema);
