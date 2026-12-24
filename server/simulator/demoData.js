// The two invented teams that play the demo matches. The teams, the players and
// "Demo" as a country are made up.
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
    country: "Demo",
    logo: "",
    players: players.map(({ _id }) => _id), // also the batting order
  };
  return { record, players };
};

const RIGHT = "Right-handed";
const LEFT = "Left-handed";

// Players are listed in batting order.
const DEMO_TEAMS = [
  demoTeam("de3000000000000000000100", "Demo Comets", "DCOM", [
    ["Tavi Brindlemoor", "Batsman", RIGHT, ""],
    ["Oskel Farrowind", "Batsman", LEFT, ""],
    ["Jorin Quillastre", "Batsman", RIGHT, ""],
    ["Benno Larkhollow", "Batsman", RIGHT, ""],
    ["Pim Ostravale", "Wicketkeeper", LEFT, ""],
    ["Corvo Thistlewane", "All-rounder", RIGHT, "Right-arm medium"],
    ["Eddo Marrowfen", "All-rounder", LEFT, "Left-arm orthodox"],
    ["Zev Copperlund", "Bowler", RIGHT, "Right-arm fast"],
    ["Ilko Summerfrost", "Bowler", RIGHT, "Right-arm leg-break"],
    ["Rafe Underbriar", "Bowler", LEFT, "Left-arm fast"],
    ["Dunstan Mossiver", "Bowler", RIGHT, "Right-arm off-break"],
  ]),
  demoTeam("de3000000000000000000200", "Demo Rockets", "DRKT", [
    ["Milo Hazelquist", "Batsman", LEFT, ""],
    ["Arden Wexcombe", "Batsman", RIGHT, ""],
    ["Kesto Bramblyn", "Batsman", RIGHT, ""],
    ["Nilo Fennimarsh", "Batsman", LEFT, ""],
    ["Hollis Tarnbeck", "Wicketkeeper", RIGHT, ""],
    ["Yoren Saltmere", "All-rounder", RIGHT, "Right-arm off-break"],
    ["Basto Elmwright", "All-rounder", RIGHT, "Right-arm fast-medium"],
    ["Lumo Ravenscar", "Bowler", LEFT, "Left-arm fast-medium"],
    ["Garrin Plumstoke", "Bowler", RIGHT, "Right-arm fast"],
    ["Voss Inkerdale", "Bowler", RIGHT, "Left-arm wrist-spin"],
    ["Teodric Nettleby", "Bowler", LEFT, "Right-arm leg-break"],
  ]),
];

// The IDs of the players in a demo team who may bowl.
const bowlersOf = ({ players }) =>
  players.filter(({ role }) => ["Bowler", "All-rounder"].includes(role)).map(({ _id }) => _id);

module.exports = { DEMO_TEAMS, bowlersOf };
