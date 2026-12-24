const AppError = require("../utils/AppError");

// Checks that each named field was sent as text. This also stops objects such as
// { "$gt": "" } from being used as database queries. Format and length rules
// stay in the models. Messages name the field but never repeat its value.
// Example: router.post("/login", requireStrings("email", "password"), login);
const requireStrings =
  (...fields) =>
  (req, res, next) => {
    const errors = {};
    for (const field of fields) {
      const value = req.body?.[field]; // body is undefined if none was sent
      if (value === undefined || value === null) {
        errors[field] = `${field} is required`;
      } else if (typeof value !== "string") {
        errors[field] = `${field} must be text`;
      } else if (value.trim() === "") {
        errors[field] = `${field} is required`;
      }
    }

    if (Object.keys(errors).length > 0) {
      return next(new AppError(400, "Validation failed", errors));
    }
    next();
  };

module.exports = requireStrings;
