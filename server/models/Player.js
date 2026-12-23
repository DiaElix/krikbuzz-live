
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

module.exports = mongoose.model("Player", playerSchema);
