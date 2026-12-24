const mongoose = require("mongoose");
const Team = require("../models/Team");

// "snapshot" means every read sees the data as it was at one moment. "majority"
// means a saved change survives if one database server fails.
const OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
};

// Runs "work" so that either all of its changes are saved or none are. Mongoose
// passes it to MongoDB's session.withTransaction(), which starts "work" again if
// another request changed the same record. So "work" must:
//   - give "session" to every database operation, or that step is not included
//   - run its steps one at a time, because MongoDB cannot run them in parallel
//   - do nothing else that must not happen twice, such as sending the response
// Transactions need a replica set. Atlas is one, but a plain local MongoDB is not.
const inTransaction = (work) => mongoose.connection.transaction(work, OPTIONS);

// Call this inside a transaction before saving anything that refers to a team.
// Returns the IDs that do not exist. If there are any, throw, so nothing is saved.
//
// It adds 1 to each team's hidden version number (__v). MongoDB notices two
// transactions getting in each other's way only if both write to the same record,
// so just reading the team would not stop deleteTeam from removing it.
//
// Everything that adds a player or match must use this. Code that does not, such
// as the seed script or an edit made in Atlas, is not protected.
const claimTeams = async (teamIds, session) => {
  const missing = [];
  for (const _id of teamIds) {
    const { matchedCount } = await Team.updateOne(
      { _id },
      { $inc: { __v: 1 } },
      { session, timestamps: false } // the team itself was not edited
    );
    if (matchedCount === 0) missing.push(_id);
  }
  return missing;
};

module.exports = { inTransaction, claimTeams };
