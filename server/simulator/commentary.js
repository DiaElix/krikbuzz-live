// Turns what happened in a demo match into text. These functions only make text: they
// use no database, clock or random numbers. "nameOf" gives a player's name from an ID.

const count = (number, one, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;

const WICKET_TEXT = {
  bowled: "is bowled",
  caught: "is caught",
  lbw: "is out leg before wicket",
  stumped: "is stumped",
  hitWicket: "is out hit wicket",
  runOut: "is run out",
};

const runsText = ({ runs, extras, extraType }) => {
  const bat = runs === 4 ? "FOUR" : runs === 6 ? "SIX" : count(runs, "run");
  if (extraType === "wide") return extras === 1 ? "wide" : `wide, ${count(extras, "run")} in all`;
  if (extraType === "noBall") return runs === 0 ? "no-ball" : `no-ball, ${bat}`;
  if (extraType === "bye") return count(extras, "bye");
  if (extraType === "legBye") return count(extras, "leg bye");
  return runs === 0 ? "no run" : bat;
};

// For example "Zev Copperlund to Tavi Brindlemoor: OUT! Tavi Brindlemoor is caught."
const ballText = (delivery, nameOf) => {
  const { batter, bowler, isWicket, wicketType, dismissedPlayer, runs, extras } = delivery;
  const start = `${nameOf(bowler)} to ${nameOf(batter)}: `;
  if (!isWicket) return `${start}${runsText(delivery)}.`;
  const scored = runs + extras > 0 ? `${runsText(delivery)}. ` : "";
  return `${start}${scored}OUT! ${nameOf(dismissedPlayer)} ${WICKET_TEXT[wicketType]}.`;
};

// One of the Commentary model's event types. The most important thing wins.
const ballEvent = ({ isWicket, extraType, runs }) => {
  if (isWicket) return "wicket";
  if (extraType === "wide" || extraType === "noBall") return extraType;
  if (runs === 6) return "six";
  return runs === 4 ? "boundary" : "normal";
};

const tossText = (winner, decision) => `${winner} won the toss and chose to ${decision}.`;

const inningsBreakText = (batted, { runs, wickets }, chasing) =>
  `${batted} finish on ${runs} for ${wickets}. ` +
  `${chasing} need ${count(runs + 1, "run")} to win.`;

// "first" is the finished first innings. "second" is the finished chase.
const resultText = (firstTeam, first, secondTeam, second) => {
  if (second.runs > first.runs) {
    return `${secondTeam} won by ${count(10 - second.wickets, "wicket")}`;
  }
  if (second.runs === first.runs) return "Match tied";
  return `${firstTeam} won by ${count(first.runs - second.runs, "run")}`;
};

module.exports = { ballText, ballEvent, tossText, inningsBreakText, resultText };
