const AppError = require("../utils/AppError");
const Team = require("../models/Team");
const Player = require("../models/Player");

// Fields are listed one by one, so a new field in a model stays private until it
// is added here.
const publicTeam = ({ _id, name, shortName, country, logo }) => ({
  _id,
  name,
  shortName,
  country,
  logo,
});

const publicPlayer = ({ _id, name, role, battingStyle, bowlingStyle }) => ({
  _id,
  name,
  role,
  battingStyle,
  bowlingStyle,
});

const listTeams = async (req, res) => {
  const teams = await Team.find().sort({ name: 1 });
  res.json({ teams: teams.map(publicTeam) });
};

const getTeam = async (req, res) => {
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const team = await Team.findById(req.params.id);
  if (!team) throw new AppError(404, "Team not found");

  // Each player names their team. Team.players is not used, because nothing
  // fills it in.
  const players = await Player.find({ team: team._id }).sort({ name: 1 });
  res.json({ team: { ...publicTeam(team), players: players.map(publicPlayer) } });
};

module.exports = { listTeams, getTeam };
