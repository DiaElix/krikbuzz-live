
const mongoose = require("mongoose");

const commentarySchema = new mongoose.Schema(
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

    delivery: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Delivery",
      default: null,
    },

    overNumber: {
      type: Number,
      required: true,
    },

    ballNumber: {
      type: Number,
      default: 0,
    },

    text: {
      type: String,
      required: true,
    },

    eventType: {
      type: String,
      enum: [
        "normal",
        "boundary",
        "six",
        "wicket",
        "wide",
        "noBall",
        "inningsBreak",
        "matchResult",
      ],
      default: "normal",
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Commentary", commentarySchema);
