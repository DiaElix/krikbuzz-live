// Loaded first by every test file. Tests must never reach the real database.
const mongoose = require("mongoose");

// dotenv does not replace values that are already set, so these win over .env.
process.env.MONGODB_URI = "mongodb://tests-must-not-connect.invalid";
process.env.MONGODB_DB_NAME = "tests-only";
process.env.JWT_SECRET = "tests-only-secret-not-used-anywhere-else";
process.env.SIMULATOR_ENABLED = "false";
process.env.GEMINI_API_KEY = ""; // and they must never ask Gemini

mongoose.connect = async () => {
  throw new Error("Tests must not connect to a database");
};

module.exports = { newId: () => new mongoose.Types.ObjectId() };
