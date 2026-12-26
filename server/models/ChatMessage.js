const mongoose = require("mongoose");

// One message that was accepted. Refused ones are never saved.
const chatMessageSchema = new mongoose.Schema(
  {
    room: { type: String, required: true }, // see services/chat.js
    // 1, 2, 3... in each room, without gaps. So a page can see whether it missed one.
    seq: { type: Number, required: true, min: 1 },
    match: { type: mongoose.Schema.Types.ObjectId, ref: "Match", required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, required: true }, // as it was then, and never an email address
    text: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, autoCreate: false, autoIndex: false }
);

chatMessageSchema.index({ room: 1, seq: 1 }, { unique: true });

// Builds the index. Nothing may be saved before this, or two messages could get one number.
let prepared = null;
chatMessageSchema.statics.prepare = function () {
  prepared ??= this.createIndexes().catch((error) => {
    prepared = null; // the next request tries again
    throw error;
  });
  return prepared;
};

module.exports = mongoose.model("ChatMessage", chatMessageSchema);
