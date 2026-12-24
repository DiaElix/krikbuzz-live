const express = require("express");
const { listMatches, getMatch } = require("../controllers/matchController");

// server.js adds "/api/matches" in front of these addresses. They are public.
const router = express.Router();

router.get("/", listMatches);
router.get("/:id", getMatch);

module.exports = router;
