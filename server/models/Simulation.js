const mongoose = require("mongoose");

// Holds what every copy of the simulator must agree on. There is one record, "demo".
// Before each ball, a simulator changes it inside the ball's transaction. If two try at
// once, MongoDB lets only one succeed, so they never both play the same ball.
const simulationSchema = new mongoose.Schema(
  {
    // A fixed name instead of a generated ID. MongoDB never allows two records with the
    // same _id, so there cannot be a second one.
    _id: {
      type: String,
      required: true,
      enum: { values: ["demo"], message: "The only simulation is demo" },
    },

    // The match being played now, or null before the first one.
    match: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Match",
      default: null,
    },

    // No ball may be bowled before this time.
    nextBallAt: {
      type: Date,
      required: true,
    },

    // Goes up by 1 each time a simulator wins a turn, so that winning always changes
    // the record.
    turn: {
      type: Number,
      default: 0,
      min: 0,
      validate: { validator: Number.isInteger, message: "turn must be a whole number" },
    },
  },
  {
    timestamps: true,
    // Loading this model must not create anything in the database. A command that asks
    // first does that.
    autoCreate: false,
    autoIndex: false,
  }
);

module.exports = mongoose.model("Simulation", simulationSchema);
