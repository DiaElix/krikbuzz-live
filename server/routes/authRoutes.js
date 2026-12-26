const express = require("express");
const { register, login, getMe } = require("../controllers/authController");
const requireAuth = require("../middleware/requireAuth");
const requireStrings = require("../middleware/requireStrings");

// server.js adds "/api/auth" in front of these addresses.
const router = express.Router();

const newAccount = [requireStrings("name", "email", "password"), register];
router.post("/signup", newAccount);
router.post("/register", newAccount); // the older name of the same address
router.post("/login", requireStrings("email", "password"), login);
router.get("/me", requireAuth, getMe);

module.exports = router;
