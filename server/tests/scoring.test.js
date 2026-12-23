const { newId } = require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Commentary = require("../models/Commentary");

// Adds each case to a valid base document, then checks that the good ones
// pass and that the bad ones fail on the expected field.
const checkCases = async (Model, base, good, bad) => {
  for (const change of good) {
    await assert.doesNotReject(
      new Model({ ...base, ...change }).validate(),
      JSON.stringify(change)
    );
  }
  for (const [change, field] of bad) {
    await assert.rejects(
      new Model({ ...base, ...change }).validate(),
      (error) => field in error.errors,
      JSON.stringify(change)
    );
  }
};

const team = newId();
const player = newId();

test("innings", () =>
  checkCases(
    Innings,
    { match: newId(), battingTeam: team, bowlingTeam: newId(), inningsNumber: 1 },
    [
      {},
      { runs: 180, wickets: 10, overs: 19.3, balls: 117, extras: { wides: 3 } },
      { inningsNumber: 4 },
    ],
    [
      [{ wickets: 11 }, "wickets"],
      [{ runs: -1 }, "runs"],
      [{ runs: 1.5 }, "runs"],
      [{ balls: -1 }, "balls"],
      [{ overs: -1 }, "overs"],
      [{ inningsNumber: 0 }, "inningsNumber"],
      [{ inningsNumber: 5 }, "inningsNumber"],
      [{ extras: { wides: -1 } }, "extras.wides"],
      [{ extras: { byes: 0.5 } }, "extras.byes"],
      [{ bowlingTeam: team }, "bowlingTeam"],
    ]
  ));

test("delivery", () => {
  const wicket = (wicketType) => ({
    isWicket: true,
    wicketType,
    dismissedPlayer: player,
  });
  const wide = { extras: 1, extraType: "wide", isLegalDelivery: false };

  return checkCases(
    Delivery,
    {
      match: newId(),
      innings: newId(),
      overNumber: 0,
      ballNumber: 1,
      batter: player,
      bowler: newId(),
    },
    [
      {},
      { runs: 6 },
      wide,
      { runs: 4, extras: 1, extraType: "noBall", isLegalDelivery: false },
      { extras: 4, extraType: "legBye" },
      wicket("bowled"),
      { runs: 1, ...wicket("runOut"), dismissedPlayer: newId() },
      { ...wide, ...wicket("stumped") },
    ],
    [
      [{ runs: -5 }, "runs"],
      [{ ballNumber: 1.5 }, "ballNumber"],
      [{ overNumber: -1 }, "overNumber"],
      [wicket("banana"), "wicketType"],
      [{ isWicket: true, dismissedPlayer: player }, "wicketType"],
      [{ isWicket: true, wicketType: "lbw" }, "dismissedPlayer"],
      [{ wicketType: "lbw" }, "wicketType"],
      [{ extras: 1 }, "extraType"],
      [{ extraType: "bye" }, "extraType"],
      [{ extras: 1, extraType: "wide" }, "isLegalDelivery"],
      [{ isLegalDelivery: false }, "isLegalDelivery"],
    ]
  );
});

test("commentary", () =>
  checkCases(
    Commentary,
    { match: newId(), innings: newId(), overNumber: 0, text: "Four!" },
    [{}, { ballNumber: 6, eventType: "boundary" }],
    [
      [{ text: "  " }, "text"],
      [{ ballNumber: -1 }, "ballNumber"],
      [{ overNumber: 0.5 }, "overNumber"],
    ]
  ));
