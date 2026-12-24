const path = require("node:path");
const mongoose = require("mongoose");

const SERVER_ROOT = path.join(__dirname, "..");

// The only error codes that may be logged. Any other code is left out, because
// it could hold a submitted value.
const NETWORK_CODES = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
]);
const DATABASE_CODES = new Set([
  13, // not authorised
  18, // authentication failed
  50, // query took too long
  89, // network timeout
  91, // server shutting down
  112, // write conflict
  121, // document failed the database's own validation
  189, // primary server stepped down
  8000, // general Atlas error
  10107, // server is not the primary
  11000, // breaks a unique index
  11600, // interrupted by shutdown
]);

// Finds "file:line" for each step in a stack trace. A stack also contains the
// error's message, so a line is used only if it names a file this app has loaded.
// Text from a message cannot pass as one by accident.
const stackLocations = (stack) =>
  String(stack)
    .split("\n")
    .filter((line) => line.length < 500)
    .map((line) => /^ +at (?:.*\()?(?:async )?(.+):(\d{1,6}):\d{1,6}\)?$/.exec(line))
    .filter((match) => match && Object.hasOwn(require.cache, match[1]))
    .slice(0, 10)
    .map(([, file, line]) => `\n    at ${path.relative(SERVER_ROOT, file)}:${line}`)
    .join("");

// Database codes are plain numbers, so they count only on errors from MongoDB.
const isKnownCode = (error, code) =>
  NETWORK_CODES.has(code) ||
  (error instanceof mongoose.mongo.MongoError && DATABASE_CODES.has(code));

// Describes an error without its message or other properties, because those can
// hold passwords, tokens or database details. It can throw if the error itself is
// malformed, so call it inside a "try".
const describeError = (error) => {
  if (!(error instanceof Error)) return "Unexpected error: not an Error object";
  const type = Object.getPrototypeOf(error).constructor.name;
  const { code } = error;
  const shownCode = isKnownCode(error, code) ? ` (code ${code})` : "";
  return `Unexpected error: ${type}${shownCode}${stackLocations(error.stack)}`;
};

module.exports = describeError;
