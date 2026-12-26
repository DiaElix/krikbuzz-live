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
const {
  submitPrediction,
  listOwnPredictions,
  getLeaderboard,
} = require("../controllers/predictionController");
const { postMessage, listMessages } = require("../controllers/chatController");
const {
  knowUser,
  askMatch,
  listLines,
  listSummaries,
} = require("../controllers/aiController");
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

router.get("/:id/leaderboard", getLeaderboard); // "demo" means all demo matches here

router.get("/:id/chat", demoToId, listMessages);
router.get("/:id/lines", demoToId, listLines); // the AI commentary
router.get("/:id/summaries", listSummaries); // "demo" can mean the match before here
router.post("/:id/ask", knowUser, askMatch);

// Everyone who is logged in
router.post("/:id/predictions", requireAuth, demoToId, submitPrediction);
router.get("/:id/predictions", requireAuth, listOwnPredictions);
router.post("/:id/chat", requireAuth, demoToId, postMessage);

// Admins only
const adminOnly = [requireAuth, requireAdmin];
const needed = requireStrings("team1", "team2", "format", "venue", "startTime");
router.post("/", adminOnly, needed, createMatch);
router.patch("/:id", adminOnly, demoToId, updateMatch);
router.delete("/:id", adminOnly, demoToId, deleteMatch);
router.post("/:id/simulate", adminOnly, simulate);

module.exports = router;
