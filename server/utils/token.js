const jwt = require("jsonwebtoken");
const AppError = require("./AppError");

const ALGORITHM = "HS256";
const LIFETIME = "1d";
const MIN_SECRET_LENGTH = 32;
const USER_ID = /^[0-9a-f]{24}$/i; // the text form of a MongoDB ObjectId

// Called once at startup, so a weak or missing secret stops the server early.
const checkJwtSecret = () => {
  const secret = process.env.JWT_SECRET ?? "";
  if (secret.trim().length < MIN_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters`
    );
  }
};

// Anyone holding a token can read its contents, so it carries only the user's ID
// ("sub"). The library adds the issue time ("iat") and expiry time ("exp").
const createToken = (userId) =>
  jwt.sign({}, process.env.JWT_SECRET, {
    subject: String(userId),
    algorithm: ALGORITHM,
    expiresIn: LIFETIME,
  });

// Returns the user's ID, or throws a 401 that is safe to show.
const readToken = (token) => {
  try {
    // Naming the algorithm stops a token from choosing a weaker one, or none.
    const { sub, exp } = jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: [ALGORITHM],
    });
    // The library accepts tokens that never expire, so check for that here.
    if (!USER_ID.test(sub) || exp === undefined) throw new Error("Unusable token");
    return sub;
  } catch (error) {
    throw new AppError(
      401,
      error instanceof jwt.TokenExpiredError
        ? "Session expired. Please log in again."
        : "Please log in"
    );
  }
};

module.exports = { checkJwtSecret, createToken, readToken };
