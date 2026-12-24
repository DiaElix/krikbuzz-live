const { STATUS_CODES } = require("node:http");
const mongoose = require("mongoose");
const AppError = require("../utils/AppError");
const describeError = require("../utils/describeError");

const { CastError, ValidationError } = mongoose.Error;
const DUPLICATE_KEY = 11000; // MongoDB's error code for breaking a unique index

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
