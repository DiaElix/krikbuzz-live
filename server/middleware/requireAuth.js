const AppError = require("../utils/AppError");
const { readToken } = require("../utils/token");
const User = require("../models/User");

// Lets a request continue only with a valid "Authorization: Bearer <token>"
// header. Later handlers can then use req.user.
const requireAuth = async (req, res, next) => {
  const [, token] = /^Bearer (\S+)$/i.exec(req.get("Authorization") ?? "") ?? [];
  if (!token) throw new AppError(401, "Please log in");

  // Loading the user means tokens of deleted accounts stop working. The model
  // leaves the password hash out of this query.
  const user = await User.findById(readToken(token));
  if (!user) throw new AppError(401, "Please log in");

  req.user = user;
  next();
};

module.exports = requireAuth;
