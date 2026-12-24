const { availableBowlers, ballProblem, checkReady } = require("./scoring");

// What can happen on a ball, and how often out of about 1000 balls. The numbers are
// estimates that give believable T20 scores. "out" says which batter is dismissed.
const OUTCOMES = [
  [335, {}],
  [375, { runs: 1 }],
  [65, { runs: 2 }],
  [4, { runs: 3 }],
  [108, { runs: 4 }],
  [48, { runs: 6 }],
  [26, { extras: 1, extraType: "wide" }],
  [3, { extras: 2, extraType: "wide" }],
  [1, { extras: 3, extraType: "wide" }],
  [2, { extras: 5, extraType: "wide" }],
  [2, { extras: 1, extraType: "noBall" }],
  [2, { runs: 1, extras: 1, extraType: "noBall" }],
  [1, { runs: 4, extras: 1, extraType: "noBall" }],
  [1, { runs: 6, extras: 1, extraType: "noBall" }],
  [3, { extras: 1, extraType: "bye" }],
  [1, { extras: 4, extraType: "bye" }],
  [10, { extras: 1, extraType: "legBye" }],
  [2, { extras: 2, extraType: "legBye" }],
  [1, { extras: 4, extraType: "legBye" }],
  [32, { wicketType: "caught", out: "striker" }],
  [10, { wicketType: "bowled", out: "striker" }],
  [5, { wicketType: "lbw", out: "striker" }],
  [1.5, { wicketType: "stumped", out: "striker" }],
  [0.3, { wicketType: "hitWicket", out: "striker" }],
  [0.3, { extras: 1, extraType: "wide", wicketType: "stumped", out: "striker" }],
  [1.5, { wicketType: "runOut", out: "striker" }],
  [1.5, { wicketType: "runOut", out: "nonStriker" }],
  [1, { runs: 1, wicketType: "runOut", out: "striker" }],
  [1, { runs: 1, wicketType: "runOut", out: "nonStriker" }],
];

// "random" must work like Math.random: a number from 0 up to, but not including, 1.
const draw = (random) => {
  const number = random();
  if (!(typeof number === "number" && number >= 0 && number < 1)) {
    throw new Error("random must return a number from 0 up to 1");
  }
  return number;
};

// Chooses a ball for playBall(). It only chooses: scoring.js decides which balls are
// possible now, for example on a free hit, and works out the score.
const randomBall = (state, random = Math.random) => {
  checkReady(state);
  const possible = OUTCOMES.map(([weight, { out, ...ball }]) => [
    weight,
    out ? { ...ball, dismissedPlayer: state[out] } : ball,
  ]).filter(([, ball]) => ballProblem(state, ball) === undefined);

  let left = draw(random) * possible.reduce((total, [weight]) => total + weight, 0);
  for (const [weight, ball] of possible) {
    left -= weight;
    if (left < 0) return ball;
  }
  return possible.at(-1)[1]; // only if rounding leaves a tiny amount over
};

// Chooses who bowls the next over, for startOver(). It picks from those who have bowled
// least, so there is always somebody left who is allowed to bowl.
const randomBowler = (state, random = Math.random) => {
  const bowled = (id) => state.bowling[id]?.balls ?? 0;
  const available = availableBowlers(state);
  const least = Math.min(...available.map(bowled));
  const choices = available.filter((id) => bowled(id) === least);
  return choices[Math.floor(draw(random) * choices.length)];
};

module.exports = { randomBall, randomBowler };
