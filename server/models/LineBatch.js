const mongoose = require("mongoose");

// Who wrote the commentary lines of 8 demo balls in a row. The balls themselves always keep the
// simulator's own text, the "template". The _id is the number of the group (0 has the balls
// with seq 1 to 8), so MongoDB lets only one server claim it. That server alone asks Gemini.
const lineBatchSchema = new mongoose.Schema(
  {
    _id: Number,
    isDone: { type: Boolean, default: false },
    lines: [
      {
        _id: false,
        seq: { type: Number, required: true }, // through all demo matches
        sequence: { type: Number, required: true }, // in its match
        match: { type: mongoose.Schema.Types.ObjectId, ref: "Match", required: true },
        source: { type: String, enum: ["ai", "template"], required: true },
        text: { type: String, required: true },
        reason: { type: String, default: null }, // why it is not from the AI
      },
    ],
  },
  { timestamps: true, autoCreate: false, autoIndex: false }
);

module.exports = mongoose.model("LineBatch", lineBatchSchema);
