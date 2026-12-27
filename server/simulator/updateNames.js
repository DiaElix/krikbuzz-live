// Gives the saved demo teams and their players the names in demoData.js. The server does this
// when it starts, so that a change of names needs nobody with access to the database.
//
// It changes only these 24 records, and only their names, short names, countries and styles.
// It does nothing unless each team has its current or a previous name, because somebody may
// have renamed a team on purpose. The check of the database reports that, and anything missing.
// Matches, balls and texts that are saved already stay as they are.
const Team = require("../models/Team");
const Player = require("../models/Player");
const { inTransaction } = require("../utils/transaction");
const { DEMO_TEAMS, PREVIOUS } = require("./demoData");

const TEAM_FIELDS = ["name", "shortName", "country"];
const PLAYER_FIELDS = ["name", "battingStyle", "bowlingStyle"];
const PLAYERS = DEMO_TEAMS.flatMap(({ players }) => players);

const pick = (record, fields) => Object.fromEntries(fields.map((field) => [field, record[field]]));
const isDifferent = (saved, record, fields) => fields.some((field) => saved[field] !== record[field]);

const findChanges = async (session = null) => {
  const nothing = { teams: [], players: [] };
  const find = (Model, records) =>
    Model.find({ _id: { $in: records.map(({ _id }) => _id) } }).session(session).lean();
  const savedTeams = await find(Team, DEMO_TEAMS.map(({ record }) => record));
  const isKnown = DEMO_TEAMS.every(({ record }, index) => {
    const saved = savedTeams.find(({ _id }) => String(_id) === record._id);
    return (
      saved &&
      [record.name, ...PREVIOUS.map(({ teams }) => teams[index])].includes(saved.name) &&
      [record.shortName, ...PREVIOUS.map(({ shortNames }) => shortNames[index])].includes(saved.shortName)
    );
  });
  if (!isKnown) return nothing;

  const teams = DEMO_TEAMS.map(({ record }) => record).filter((record) =>
    isDifferent(savedTeams.find(({ _id }) => String(_id) === record._id), record, TEAM_FIELDS)
  );
  const savedPlayers = await find(Player, PLAYERS);
  const players = PLAYERS.filter((player) => {
    const saved = savedPlayers.find(({ _id }) => String(_id) === player._id);
    return saved && isDifferent(saved, player, PLAYER_FIELDS);
  });
  return { teams, players };
};

const updateAll = (records, valuesOf) =>
  records.map((record) => ({
    updateOne: { filter: { _id: record._id }, update: { $set: valuesOf(record) } },
  }));

// Returns whether anything was changed. All names change together, or none.
const updateNames = async () => {
  const count = ({ teams, players }) => teams.length + players.length;
  if (count(await findChanges()) === 0) return false; // as at nearly every start
  let isChanged;
  await inTransaction(async (session) => {
    const changes = await findChanges(session); // another server may have been faster
    const { teams, players } = changes;
    isChanged = count(changes) > 0;
    if (teams.length > 0) await Team.bulkWrite(updateAll(teams, (team) => pick(team, TEAM_FIELDS)), { session });
    if (players.length === 0) return;
    // First a name that nobody has, because two players of a team may have changed places.
    await Player.bulkWrite(updateAll(players, ({ _id }) => ({ name: _id })), { session });
    await Player.bulkWrite(updateAll(players, (player) => pick(player, PLAYER_FIELDS)), { session });
  });
  return isChanged;
};

module.exports = { updateNames };
