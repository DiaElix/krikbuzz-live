// An error whose message is safe to show to the user, for example:
//   throw new AppError(404, "Match not found");
// "errors" is optional and holds one message per field: { email: "..." }.
class AppError extends Error {
  constructor(status, message, errors) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.expose = true; // tells errorHandler that the message may be sent
    this.errors = errors;
  }
}

module.exports = AppError;
