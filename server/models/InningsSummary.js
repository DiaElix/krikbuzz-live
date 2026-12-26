const mongoose = require("mongoose");

// The summary of an innings that has ended. The _id is "<match ID>:<innings number>", so it is
// written once, also with several servers.
const inningsSummarySchema = new mongoose.Schema(
  {
    _id: String,
    match: { type: mongoose.Schema.Types.ObjectId, ref: "Match", required: true },
    inningsNumber: { type: Number, required: true },
    summary: { type: String, required: true },
    highlights: {
      type: [String],
      validate: { validator: ({ length }) => length === 3, message: "Must be 3 highlights" },
    },
    source: { type: String, enum: ["ai", "template"], required: true },
  },
  { timestamps: true, autoCreate: false, autoIndex: false }
);

module.exports = mongoose.model("InningsSummary", inningsSummarySchema);
