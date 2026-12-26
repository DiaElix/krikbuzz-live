const AppError = require("../utils/AppError");
const clientAddress = require("../utils/clientAddress");
const { createRateLimit } = require("../services/rateLimit");

// Limits for logging in and signing up, in any 15 minutes. A whole school or office can share one
// address, and testers create many accounts. So the limits for an address are high, and only guessing
// the password of one account is stopped early. A login that works sets that count back to 0.
// The counts are in memory: a restart clears them, and several servers would each count alone.
const LIMITS = { guesses: 10, logins: 200, signups: 100, within: 15 * 60 * 1000 };

const check = (wait, res) => {
  if (wait <= 0) return;
  const seconds = Math.ceil(wait / 1000);
  res.set("Retry-After", String(seconds));
  const time = seconds < 60 ? `${seconds} s` : `${Math.ceil(seconds / 60)} min`;
  throw new AppError(429, `Too many attempts. Try again in ${time}.`);
};

// Tests pass their own limits.
const createAuthLimits = (limits) => {
  const { guesses, logins, signups, within } = { ...LIMITS, ...limits };
  const waitForGuess = createRateLimit({ most: guesses, within });
  const waitForLogin = createRateLimit({ most: logins, within });
  const waitForSignup = createRateLimit({ most: signups, within });

  return {
    limitSignup: (req, res, next) => {
      check(waitForSignup(clientAddress(req)), res);
      next();
    },
    // Must come after requireStrings, because it reads the email.
    limitLogin: (req, res, next) => {
      const address = clientAddress(req);
      check(waitForLogin(address), res);
      // Written like the User model saves it, or "ASHA@..." would get 10 more guesses. No address
      // is longer than 254 characters.
      const key = `${address} ${req.body.email.trim().toLowerCase().slice(0, 254)}`;
      // Counted before the password is checked, so that many guesses at once do not slip through.
      check(waitForGuess(key), res);
      res.once("finish", () => {
        if (res.statusCode < 400) waitForGuess.forget(key);
      });
      next();
    },
  };
};

module.exports = { createAuthLimits };
