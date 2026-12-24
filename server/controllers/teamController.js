const AppError = require("../utils/AppError");
const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");
const { inTransaction } = require("../utils/transaction");

// The only fields an admin can send. Players are linked through Player.team.
const EDITABLE = ["name", "shortName", "country", "logo"];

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

// Returns the submitted fields, or throws a 400. The model checks for blank or long
// values and bad logos. Unknown fields are refused, so typing mistakes are noticed.
const readTeamFields = (body) => {
  const sent = Object.keys(body ?? {}); // body is undefined if none was sent
  if (sent.length === 0 || sent.some((field) => !EDITABLE.includes(field))) {
    throw new AppError(400, `Send only these fields: ${EDITABLE.join(", ")}`);
  }

  const errors = {};
  for (const field of sent) {
    if (typeof body[field] !== "string") errors[field] = `${field} must be text`;
  }
  if (Object.keys(errors).length > 0) {
    throw new AppError(400, "Validation failed", errors);
  }
  return body;
};

// Refuses a name that another team has, ignoring capitals. Two requests at the
// same instant could both pass, because no unique index covers names. shortName
// has one, so its duplicates are always refused, by MongoDB itself.
const checkNameIsFree = async (name, otherThan = {}) => {
  const taken = await Team.exists({ name, ...otherThan }).collation({
    locale: "en",
    strength: 2, // "India" equals "INDIA"
  });
  if (taken) throw new AppError(409, "Record already exists", { name: "Already in use" });
};

const createTeam = async (req, res) => {
  const fields = readTeamFields(req.body);
  await checkNameIsFree(fields.name);
  const team = await Team.create(fields);
  res.status(201).json({ team: publicTeam(team) });
};

// Finding and updating is one step in MongoDB, and it never creates a team.
const updateTeam = async (req, res) => {
  const { id } = req.params;
  const fields = readTeamFields(req.body);
  if (fields.name !== undefined) {
    await checkNameIsFree(fields.name, { _id: { $ne: id } });
  }
  const team = await Team.findOneAndUpdate(
    { _id: id },
    { $set: fields },
    { returnDocument: "after", runValidators: true }
  );
  if (!team) throw new AppError(404, "Team not found");
  res.json({ team: publicTeam(team) });
};

// Deletes only a team that nothing uses. Players and matches are never deleted.
//
// The checks and the delete are one transaction. If a player or match is added in
// the meantime with claimTeams, MongoDB cancels one of the two and it starts again,
// so a team can never disappear from under a new player or match.
const deleteTeam = async (req, res) => {
  await inTransaction(async (session) => {
    const team = await Team.findById(req.params.id).session(session);
    if (!team) throw new AppError(404, "Team not found");

    const { _id } = team;
    const player = await Player.exists({ team: _id }).session(session);
    const match = await Match.exists({
      $or: [{ team1: _id }, { team2: _id }, { tossWinner: _id }],
    }).session(session);
    if (player || match) {
      throw new AppError(409, "This team is still in use, so it cannot be deleted", {
        ...(player && { players: "The team still has players" }),
        ...(match && { matches: "The team is part of a match" }),
      });
    }

    await Team.deleteOne({ _id }).session(session);
  });
  res.status(204).end(); // only after the change has been saved
};

module.exports = { listTeams, getTeam, createTeam, updateTeam, deleteTeam };
