// Shares out Gemini's daily quota. The free tier allows 15 requests a minute for each model.
// Google does not publish the number per day, so this expects 500. Chat moderation has no
// limit here: what the others may use leaves enough for it.
//
//                        gemini-3.5-flash-lite          gemini-3.1-flash-lite
//   chat moderation      first choice                   if the other one fails
//   Ask                  first choice, 200 a day        if the other one fails
//   innings summaries    first choice, 60 a day         if the other one fails
//   ball commentary      never                          350 a day
const AiUsage = require("../models/AiUsage");

const numberFrom = (name, normal) => {
  const value = Number(process.env[name] || normal);
  return Number.isInteger(value) && value >= 0 ? value : normal;
};
const MOST = {
  commentary: () => numberFrom("AI_COMMENTARY_PER_DAY", 350),
  ask: () => numberFrom("AI_ASK_PER_DAY", 200),
  summary: () => numberFrom("AI_SUMMARIES_PER_DAY", 60),
};
const DUPLICATE_KEY = 11000;

// Google's day begins at midnight in California.
const today = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());

// Counts one call for all servers together. Returns false if today's share is used up.
const takeCall = async (use) => {
  const most = MOST[use]();
  if (most === 0) return false;
  try {
    await AiUsage.updateOne(
      { _id: `${use}:${today()}`, calls: { $lt: most } },
      { $inc: { calls: 1 } },
      { upsert: true }
    );
    return true;
  } catch (error) {
    // The record exists, but has no calls left. So MongoDB tried to make a second one.
    if (error?.code === DUPLICATE_KEY) return false;
    throw error;
  }
};

module.exports = { takeCall };
