// The balls of a match as GET /api/matches/:id/balls and the WebSocket /ws send them.
//
// "seq" is a ball's number. In an ordinary match it is the delivery's sequence: 1, 2, 3...
// The demo plays one match after another, and there "seq" goes on counting through all of
// them. Each demo match stores how many balls came before it ("seqOffset"), so a ball has
// the same seq whether it is asked for with "demo" or with its match's own ID.
//
// "commentary" is the simulator's own text here ("template"), because a ball never waits for the
// AI. The REST API puts the AI line in its place when there is one, see addLines in commentator.js.
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const Player = require("../models/Player");
const { damage } = require("../controllers/scoreController");
const { createTurns } = require("./turns");

const DEMO = "demo";
const BATCH = 500; // balls that are read at once
const LONG = 500; // more balls than this are a long history

// Long histories are read one batch at a time, whoever asks, with a pause after each batch. Without
// this, a few of them at once would keep a small server so busy that the live balls come late.
// Viewers who missed only some balls never wait here, and neither do the live balls.
const longTurns = createTurns({ pause: 100, busyPause: 300 }); // milliseconds

// "majority" gives only what stays saved if a database server fails.
const read = (query) => query.readConcern("majority").lean();

const MATCH_FIELDS = ["seqOffset", "deliveryCount", "team1", "team2"];
const offsetOf = ({ seqOffset }) => seqOffset ?? 0;
const lastSeqOf = (match) => offsetOf(match) + (match.deliveryCount ?? 0);

// The matches with balls after "since", oldest first.
const findMatches = async (id, since) => {
  if (id !== DEMO) {
    const match = await read(Match.findById(id).select(MATCH_FIELDS));
    return match && lastSeqOf(match) > since ? [match] : [];
  }
  return read(
    Match.find({
      isDemo: true,
      $expr: { $gt: [{ $add: ["$seqOffset", "$deliveryCount"] }, since] },
    })
      .select(MATCH_FIELDS)
      .sort({ seqOffset: 1 })
  );
};

// The seq of the newest demo ball, or 0 before the first one.
const lastDemoSeq = async () => {
  const query = Match.findOne({ isDemo: true, seqOffset: { $gte: 0 } });
  const match = await read(query.select(MATCH_FIELDS).sort({ seqOffset: -1 }));
  return match ? lastSeqOf(match) : 0;
};

const publicBall = (ball, match, innings, names) => {
  const nameOf = (id) => (id ? names.get(String(id)) ?? null : null);
  return {
    seq: offsetOf(match) + ball.sequence,
    matchId: String(match._id),
    innings: innings.get(String(ball.innings)) ?? null,
    over: ball.overNumber, // the first over is 0, so 16.3 is over 16, ball 3
    ball: ball.ballNumber, // the ball after a wide or no-ball has the same number again
    batter: nameOf(ball.batter),
    nonStriker: nameOf(ball.nonStriker),
    bowler: nameOf(ball.bowler),
    runs: ball.runs, // off the bat
    extras: ball.extras,
    extraType: ball.extraType ?? null,
    totalRuns: ball.runs + ball.extras,
    isLegalDelivery: ball.isLegalDelivery,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType ?? null,
    dismissedPlayer: nameOf(ball.dismissedPlayer),
    commentary: ball.commentary ?? "",
    commentarySource: "template",
    createdAt: ball.createdAt,
  };
};

// Gives every ball with a seq above "since", in order, as lists of at most BATCH balls.
// "id" is "demo" or a match ID. Nothing is given for a match that does not exist.
//
// A match and its balls are saved together, so all balls up to the match's count must be
// there. If one is missing, this throws. A gap would otherwise look like a complete answer.
//
// "isWanted" says whether somebody still waits for the balls. If not, the list ends early.
async function* ballsAfter(id, since, isWanted = () => true) {
  const matches = await findMatches(id, since);
  if (matches.length === 0) return;
  // After the matches, so that the innings of every counted ball exist already.
  const readNames = () =>
    Promise.all([
      read(
        Innings.find({ match: { $in: matches.map(({ _id }) => _id) } }).select("inningsNumber")
      ),
      read(
        Player.find({ team: { $in: matches.flatMap(({ team1, team2 }) => [team1, team2]) } })
          .select("name")
      ),
    ]);
  const isLong = lastSeqOf(matches.at(-1)) - since > LONG;
  const inTurn = (work) => (isLong ? longTurns.take(work, isWanted) : work());
  const found = await inTurn(readNames);
  if (!found) return; // nobody waits for the balls any more
  const [allInnings, players] = found;
  const innings = new Map(allInnings.map((one) => [String(one._id), one.inningsNumber]));
  const names = new Map(players.map(({ _id, name }) => [String(_id), name]));

  for (const match of matches) {
    let last = Math.max(since - offsetOf(match), 0);
    while (last < match.deliveryCount) {
      const from = last;
      const readBatch = () =>
        read(
          Delivery.find({ match: match._id, sequence: { $gt: from, $lte: match.deliveryCount } })
            .sort({ sequence: 1 })
            .limit(BATCH)
        );
      const balls = await inTurn(readBatch);
      if (!balls) return;
      const isWhole =
        balls.length > 0 && balls.every(({ sequence }, index) => sequence === last + index + 1);
      if (!isWhole) throw damage("The records of a ball are missing");
      last += balls.length;
      yield balls.map((ball) => publicBall(ball, match, innings, names));
    }
  }
}

// Reads ?since=. A missing one means 0, which is every ball. Returns null if it is wrong.
const readSince = (value = "0") =>
  typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : null;

module.exports = { DEMO, ballsAfter, lastDemoSeq, readSince };
