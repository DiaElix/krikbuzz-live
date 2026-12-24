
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

    // The sequence of the delivery this text belongs to. 0 means before the first ball.
    // Several texts can share a number, for example a wicket that ends the innings.
    sequence: {
      type: Number,
      required: true,
      min: 0,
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
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: "ballNumber must be a whole number" },
    },

    text: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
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
  {
    timestamps: true,
    // The index below is built only by a command that asks first, never just by
    // starting the server.
    autoIndex: false,
  }
);

// Finds a match's commentary in order.
commentarySchema.index({ match: 1, sequence: 1 });

module.exports = mongoose.model("Commentary", commentarySchema);
