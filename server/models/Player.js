
const mongoose = require("mongoose");

const playerSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },

    role: {
      type: String,
      enum: ["Batsman", "Bowler", "All-rounder", "Wicketkeeper"],
      required: true,
    },

    battingStyle: {
      type: String,
      trim: true,
      default: "",
    },

    bowlingStyle: {
      type: String,
      trim: true,
      default: "",
    },

    team: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Team",
      required: true,
    },
  },
  { timestamps: true }
);

// A team cannot have two players with the same name. MongoDB enforces this even
// when two processes write at once. It also speeds up loading a team's squad.
playerSchema.index({ team: 1, name: 1 }, { unique: true });

module.exports = mongoose.model("Player", playerSchema);
