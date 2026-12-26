const AppError = require("../utils/AppError");
const { createToken } = require("../utils/token");
const User = require("../models/User");

// The hash of a random password that nobody knows. Its "12" must match
// SALT_ROUNDS in the User model, so that checking it takes equally long.
const UNKNOWN_USER = new User({
  password: "$2b$12$rNDCGfe5pOu0yJpbfGvYE.0q.YMiFWk9Bg6vonkZY2GYm0c.EE7lG",
});

// Fields are listed one by one, so a new field in the model stays private until
// it is added here.
//
// The roles are "fan" and "admin". Fans are stored as "user", as they always were, so older
// accounts need no change. Anything but "admin" counts as a fan, as in requireAdmin.
const publicProfile = ({ _id, name, email, role }) => ({
  _id,
  name,
  email,
  role: role === "admin" ? "admin" : "fan",
});

const loggedIn = (user) => ({
  user: publicProfile(user),
  token: createToken(user._id),
});

// The model checks the values and hashes the password. If the email is taken,
// its unique index rejects the save and errorHandler sends a 409.
const register = async (req, res) => {
  const { name, email, password } = req.body; // anything else sent is ignored
  const user = await User.create({ name, email, password });
  res.status(201).json(loggedIn(user));
};

// An unknown email and a wrong password give the same answer, after the same
// amount of work, so neither reveals which emails are registered.
const login = async (req, res) => {
  const { email, password } = req.body;
  const user = await User.findOne({ email }).select("+password");
  const matches = await (user ?? UNKNOWN_USER).comparePassword(password);
  if (!user || !matches) throw new AppError(401, "Incorrect email or password");
  res.json(loggedIn(user));
};

// requireAuth has already loaded the user.
const getMe = (req, res) => {
  res.json({ user: publicProfile(req.user) });
};

module.exports = { register, login, getMe };
