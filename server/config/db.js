
const mongoose = require("mongoose");
const redact = require("../utils/redact");

const connectDB = async () => {
  try {
    // Optional. When unset, MongoDB uses the name in MONGODB_URI, or "test".
    const dbName = process.env.MONGODB_DB_NAME;

    await mongoose.connect(process.env.MONGODB_URI, dbName ? { dbName } : {});

    console.log("MongoDB Atlas connected successfully!");
    console.log("Using database:", mongoose.connection.name);
  } catch (error) {
    console.error("MongoDB connection failed:", redact(error.message));
    process.exit(1);
  }
};

module.exports = connectDB;
