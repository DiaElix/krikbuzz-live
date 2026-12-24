const { STATUS_CODES } = require("node:http");
const path = require("node:path");
const mongoose = require("mongoose");
const AppError = require("../utils/AppError");

const { CastError, ValidationError } = mongoose.Error;
const DUPLICATE_KEY = 11000; // MongoDB's error code for breaking a unique index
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
  DUPLICATE_KEY,
  11600, // interrupted by shutdown
]);

// Describes one failed field. Cast errors and crashed validators (which have a
// "reason") can repeat the submitted value or internal details, so they get a
// general message instead.
const fieldMessage = (error) => {
  if (error instanceof CastError || error.reason) return "Invalid value";
  if (error.kind === "required") return `${error.path} is required`;
  // Mongoose's default messages repeat the submitted value. They all contain
  // backticks, so messages written in our models must not.
  if (error.message.includes("`")) return "Invalid value";
  return error.message;
};

// Builds { field: message } from a list of [field, message] pairs.
const response = (status, message, fields) => ({
  status,
  body: fields ? { message, errors: Object.fromEntries(fields) } : { message },
});

const serverError = () =>
  response(500, "Something went wrong. Please try again later.");

// Decides what the user may see. Anything not recognised here becomes a general
// 500, so a new kind of error is hidden by default.
const toResponse = (error) => {
  if (error instanceof ValidationError) {
    const fields = Object.entries(error.errors).map(([field, detail]) => [
      field,
      fieldMessage(detail),
    ]);
    return response(400, "Validation failed", fields);
  }

  // For example, findById("abc"): the text cannot be turned into an ObjectId.
  if (error instanceof CastError) {
    const message = error.kind === "ObjectId" ? "Invalid ID" : "Invalid value";
    return response(400, message, [[error.path, message]]);
  }

  // Only the field names are sent, never the value that already exists.
  if (error?.code === DUPLICATE_KEY) {
    const fields = Object.keys(error.keyPattern ?? {});
    return response(
      409,
      "Record already exists",
      fields.map((field) => [field, "Already in use"])
    );
  }

  // express.json() could not read the request body.
  if (error?.type === "entity.parse.failed") {
    return response(400, "Request body is not valid JSON");
  }

  // Only 4xx statuses describe a problem the user can fix. An AppError's message
  // was written for users. Other errors, such as Express's "body too large", get
  // the standard text, because their messages can repeat parts of the request.
  const status = error?.status;
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    if (error instanceof AppError) {
      const fields = error.errors && Object.entries(error.errors);
      return response(status, error.message, fields);
    }
    return response(status, STATUS_CODES[status] ?? "Request failed");
  }

  return serverError();
};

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
// hold passwords, tokens or database details.
const describeError = (error) => {
  if (!(error instanceof Error)) return "Unexpected error: not an Error object";
  const type = Object.getPrototypeOf(error).constructor.name;
  const { code } = error;
  const shownCode = isKnownCode(error, code) ? ` (code ${code})` : "";
  return `Unexpected error: ${type}${shownCode}${stackLocations(error.stack)}`;
};

// Must never throw: Express would then log the original error in full, or show
// a stack trace to the user.
const logError = (error) => {
  let description = "Unexpected error: no details available";
  try {
    description = describeError(error);
  } catch {
    // Keep the general description.
  }
  try {
    console.error(description);
  } catch {
    // Logging is unavailable, but the user still needs a response.
  }
};

// Express recognises error handlers by their four parameters, so "next" must
// stay. It is not called, because Express would log the whole error.
const errorHandler = (error, req, res, next) => {
  // Part of a response was already sent, so the only option is to cut it off.
  if (res.headersSent) {
    logError(error);
    return res.destroy();
  }

  // The JSON text is made here rather than by res.json(), which would throw
  // outside this "try" if the body held something JSON cannot represent.
  let status;
  let json;
  try {
    const result = toResponse(error);
    json = JSON.stringify(result.body);
    status = result.status;
  } catch {
    const result = serverError(); // the error object itself was malformed
    json = JSON.stringify(result.body);
    status = result.status;
  }

  if (status === 500) logError(error);
  res.status(status).type("json").send(json);
};

module.exports = errorHandler;
