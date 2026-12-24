// An error whose message is safe to show to the user, for example:
//   throw new AppError(404, "Match not found");
class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.expose = true; // tells errorHandler that the message may be sent
  }
}

module.exports = AppError;
