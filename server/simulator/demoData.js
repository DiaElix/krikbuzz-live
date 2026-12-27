// The two teams that play the demo matches.
//
// The IDs are fixed, so that every run means the same records. Normal IDs start with
// the time they were made. These start with a time in the year 2088, so MongoDB will
// not give one of them to another record.
const demoTeam = (id, name, shortName, squad) => {
  const players = squad.map(([playerName, role, battingStyle, bowlingStyle], index) => ({
    _id: `${id.slice(0, -2)}${String(index + 1).padStart(2, "0")}`,
    name: playerName,
    role,
    battingStyle,
    bowlingStyle,
    team: id,
  }));
  const record = {
    _id: id,
    name,
    shortName,
    country: name, // both are national teams
    logo: "",
    players: players.map(({ _id }) => _id), // also the batting order
  };
  return { record, players };
};

const RIGHT = "Right-handed";
const LEFT = "Left-handed";

// ALL NAMES OF THE DEMO MATCH ARE HERE. They are real teams, players and a real ground, but
// what the simulator makes them do is invented, so the page says that the match is simulated.
//
// To use other names, change them here and add the old team names, venue and short names to
// PREVIOUS. The server then renames the saved records when it starts. See updateNames.js.
//   - Keep the IDs, and each place's role: 4 batsmen, a wicketkeeper, 2 all-rounders, 4 bowlers.
//     A match that is being played goes on with them.
//   - No surname twice, because the commentary may use a surname alone.
//   - A short name must be free. The sample teams of "npm run seed" have IND and AUS.
const VENUE = "Wankhede Stadium, Mumbai";

// Players are listed in batting order.
const DEMO_TEAMS = [
  demoTeam("de3000000000000000000100", "India", "IN", [
    ["Abhishek Sharma", "Batsman", LEFT, ""],
    ["Ishan Kishan", "Batsman", LEFT, ""],
    ["Tilak Varma", "Batsman", LEFT, ""],
    ["Suryakumar Yadav", "Batsman", RIGHT, ""],
    ["Sanju Samson", "Wicketkeeper", RIGHT, ""],
    ["Hardik Pandya", "All-rounder", RIGHT, "Right-arm fast-medium"],
    ["Axar Patel", "All-rounder", LEFT, "Left-arm orthodox"],
    ["Harshit Rana", "Bowler", RIGHT, "Right-arm fast"],
    ["Arshdeep Singh", "Bowler", LEFT, "Left-arm fast-medium"],
    ["Varun Chakravarthy", "Bowler", RIGHT, "Right-arm leg-break"],
    ["Jasprit Bumrah", "Bowler", RIGHT, "Right-arm fast"],
  ]),
  demoTeam("de3000000000000000000200", "Australia", "AU", [
    ["Travis Head", "Batsman", LEFT, ""],
    ["Mitchell Marsh", "Batsman", RIGHT, ""],
    ["Steve Smith", "Batsman", RIGHT, ""],
    ["Tim David", "Batsman", RIGHT, ""],
    ["Josh Inglis", "Wicketkeeper", RIGHT, ""],
    ["Glenn Maxwell", "All-rounder", RIGHT, "Right-arm off-break"],
    ["Marcus Stoinis", "All-rounder", RIGHT, "Right-arm medium"],
    ["Pat Cummins", "Bowler", RIGHT, "Right-arm fast"],
    ["Nathan Ellis", "Bowler", RIGHT, "Right-arm fast-medium"],
    ["Adam Zampa", "Bowler", RIGHT, "Right-arm leg-break"],
    ["Josh Hazlewood", "Bowler", LEFT, "Right-arm fast-medium"],
  ]),
];

// The names that this file had before, with the teams in the same order. Saved matches still
// have the old venue and results, and a match that was being played goes on after the change.
const PREVIOUS = [
  { teams: ["Demo Comets", "Demo Rockets"], shortNames: ["DCOM", "DRKT"], venue: "Demo Oval" },
];

// The IDs of the players in a demo team who may bowl.
const bowlersOf = ({ players }) =>
  players.filter(({ role }) => ["Bowler", "All-rounder"].includes(role)).map(({ _id }) => _id);

module.exports = { DEMO_TEAMS, PREVIOUS, VENUE, bowlersOf };
