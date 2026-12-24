const express = require("express");
const { register, login, getMe } = require("../controllers/authController");
const requireAuth = require("../middleware/requireAuth");
const requireStrings = require("../middleware/requireStrings");

// server.js adds "/api/auth" in front of these addresses.
const router = express.Router();

router.post("/register", requireStrings("name", "email", "password"), register);
router.post("/login", requireStrings("email", "password"), login);
router.get("/me", requireAuth, getMe);

module.exports = router;
