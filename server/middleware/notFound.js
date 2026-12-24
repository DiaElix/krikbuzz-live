const AppError = require("../utils/AppError");

// Runs only when no route answered the request. It passes a 404 on, so that
// errorHandler sends every error response in the same format.
// req.path leaves out the query string, which could contain private values.
const notFound = (req, res, next) => {
  next(new AppError(404, `Route not found: ${req.method} ${req.path}`));
};

module.exports = notFound;
