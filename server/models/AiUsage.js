const mongoose = require("mongoose");

// How often Gemini was asked on one day, for example { _id: "ask:2026-12-26", calls: 12 }.
const aiUsageSchema = new mongoose.Schema(
  { _id: String, calls: { type: Number, default: 0 } },
  { autoCreate: false, autoIndex: false }
);

module.exports = mongoose.model("AiUsage", aiUsageSchema);
