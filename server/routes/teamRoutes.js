const express = require("express");
const {
  listTeams,
  getTeam,
  createTeam,
  updateTeam,
  deleteTeam,
} = require("../controllers/teamController");
const requireAuth = require("../middleware/requireAuth");
const requireAdmin = require("../middleware/requireAdmin");
const requireStrings = require("../middleware/requireStrings");

// server.js adds "/api/teams" in front of these addresses.
const router = express.Router();

// Public
router.get("/", listTeams);
router.get("/:id", getTeam);

// Admins only
const adminOnly = [requireAuth, requireAdmin];
router.post("/", adminOnly, requireStrings("name", "shortName", "country"), createTeam);
router.patch("/:id", adminOnly, updateTeam);
router.delete("/:id", adminOnly, deleteTeam);

module.exports = router;
