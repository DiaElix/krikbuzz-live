const express = require("express");
const {
  listMatches,
  getMatch,
  createMatch,
  updateMatch,
  deleteMatch,
} = require("../controllers/matchController");
const {
  getDemoMatch,
  getScore,
  getDeliveries,
  getCommentary,
} = require("../controllers/scoreController");
const { demoToId, getBalls, simulate } = require("../controllers/ballController");
const requireAuth = require("../middleware/requireAuth");
const requireAdmin = require("../middleware/requireAdmin");
const requireStrings = require("../middleware/requireStrings");

// server.js adds "/api/matches" in front of these addresses.
const router = express.Router();

// Public
router.get("/", listMatches);
router.get("/demo", getDemoMatch); // before "/:id", which would take "demo" for an ID
router.get("/:id", getMatch);
router.get("/:id/score", demoToId, getScore);
router.get("/:id/deliveries", demoToId, getDeliveries);
router.get("/:id/commentary", demoToId, getCommentary);
router.get("/:id/balls", getBalls); // "demo" means all demo matches here

// Admins only
const adminOnly = [requireAuth, requireAdmin];
const needed = requireStrings("team1", "team2", "format", "venue", "startTime");
router.post("/", adminOnly, needed, createMatch);
router.patch("/:id", adminOnly, demoToId, updateMatch);
router.delete("/:id", adminOnly, demoToId, deleteMatch);
router.post("/:id/simulate", adminOnly, simulate);

module.exports = router;
