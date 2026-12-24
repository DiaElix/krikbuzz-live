const { STATUS_CODES } = require("node:http");
const mongoose = require("mongoose");

const { CastError, ValidationError } = mongoose.Error;
const DUPLICATE_KEY = 11000; // MongoDB's error code for breaking a unique index

// Describes one failed field. Cast errors and crashed validators (which have a
// "reason") can repeat the submitted value or internal details, so they get a
// general message instead.
const fieldMessage = (error) => {
  if (error instanceof CastError || error.reason) return "Invalid value";
  if (error.kind === "required") return `${error.path} is required`;
  return error.message;
};

// Builds { field: message } from a list of [field, message] pairs.
const response = (status, message, fields) => ({
  status,
  body: fields ? { message, errors: Object.fromEntries(fields) } : { message },
});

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

  // AppError, and errors from Express itself such as "body too large".
  const status = error?.status;
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return response(status, error.expose ? error.message : STATUS_CODES[status]);
  }

  return response(500, "Something went wrong. Please try again later.");
};

// Express recognises error handlers by their four parameters, so "next" must stay.
const errorHandler = (error, req, res, next) => {
  // Part of a response was already sent, so let Express close the connection.
  if (res.headersSent) return next(error);

  const { status, body } = toResponse(error);

  // Unexpected errors are logged in full here, on the server only.
  if (status === 500) console.error(error);

  res.status(status).json(body);
};

module.exports = errorHandler;
