const express = require("express");
const { listTeams, getTeam } = require("../controllers/teamController");

// server.js adds "/api/teams" in front of these addresses. They are public.
const router = express.Router();

router.get("/", listTeams);
router.get("/:id", getTeam);

module.exports = router;
