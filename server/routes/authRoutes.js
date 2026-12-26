const express = require("express");
const { register, login, getMe } = require("../controllers/authController");
const requireAuth = require("../middleware/requireAuth");
const requireStrings = require("../middleware/requireStrings");
const { createAuthLimits } = require("../middleware/authLimits");

// server.js adds "/api/auth" in front of these addresses.
const router = express.Router();

const { limitLogin, limitSignup } = createAuthLimits();
const newAccount = [requireStrings("name", "email", "password"), limitSignup, register];
router.post("/signup", newAccount);
router.post("/register", newAccount); // the older name of the same address
router.post("/login", requireStrings("email", "password"), limitLogin, login);
router.get("/me", requireAuth, getMe);

module.exports = router;
