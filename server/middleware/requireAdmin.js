const AppError = require("../utils/AppError");

// Use after requireAuth, which loads the user from the database on every
// request. A role that is missing or unknown counts as "not an admin".
// Example: router.post("/", requireAuth, requireAdmin, createTeam);
const requireAdmin = (req, res, next) => {
  if (req.user?.role !== "admin") throw new AppError(403, "Administrators only");
  next();
};

module.exports = requireAdmin;
