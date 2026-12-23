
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

    overNumber: {
      type: Number,
      required: true,
    },

    ballNumber: {
      type: Number,
      required: true,
    },

    batter: {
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
    },

    extras: {
      type: Number,
      default: 0,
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
  { timestamps: true }
);

module.exports = mongoose.model("Delivery", deliverySchema);
