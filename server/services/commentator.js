// Writes AI commentary for the demo balls, beside the simulator. A ball is always sent first,
// with the simulator's own text (the "template"). The AI line follows when it is ready.
//
// WHY 8 BALLS TOGETHER: the demo bowls about 27 balls a minute, but Gemini's free tier allows 15
// requests a minute and only some hundreds a day. One request for 8 balls needs about 3.4 a
// minute. Gemini is asked only while somebody is watching, and only until the day's share is used
// up (see aiBudget.js). After that the templates stay.
//
// SEVERAL SERVERS: the groups are fixed by the balls' seq, so all servers agree on them. The first
// one to save the group's record writes its lines. The others wait for them, and then send them to
// their own viewers. If a server stops in the middle, its group keeps the templates.
const mongoose = require("mongoose");
const Match = require("../models/Match");
const LineBatch = require("../models/LineBatch");
const describeError = require("../utils/describeError");
const { gemini } = require("./gemini");
const { takeCall } = require("./aiBudget");
const { problemOfLine } = require("./checkText");
const { createSummarizer } = require("./summaries");
const { DEMO, ballsAfter, lastDemoSeq } = require("./balls");

const SIZE = 8;
const MODELS = ["gemini-3.1-flash-lite"]; // so the quota of the first one is left for the fans
const TIMEOUT = 12000; // milliseconds, like all times here
const LOOK_EVERY = 3000; // while there are viewers. Another server may play the balls.
const LEAVE_TO_OTHERS = 8000; // how long a server without viewers or Gemini waits for a better one
const DUPLICATE_KEY = 11000;

const INSTRUCTION = `You are a lively cricket commentator. The input is a JSON list of balls. For each
ball write one line of 6 to 14 words in English, and return it with the ball's id.

Use only the data of that ball: the names, written in full, and the result. The bowler bowls to the batter.
Mention nothing else: no kind of shot or ball, no direction or place, no speed, no fielder, no crowd, no
match situation, no other ball, and no number that is not in the result. Use plain words.

Begin the lines in different ways. Good examples, for other players:
"FOUR! Ann Example smashes Bob Sample for a brilliant boundary."
"No run. Bob Sample keeps it tight against Ann Example."
"Dot ball! Ann Example gets nothing from Bob Sample."
"A single for Ann Example, off Bob Sample."
"Ann Example takes two runs off Bob Sample."
"Massive! Ann Example launches Bob Sample for six."
"Wide! Bob Sample gives away 1 extra run."
"OUT! Ann Example is caught, and Bob Sample strikes."
"Leg bye, and 1 extra run is added."`;
const SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: { id: { type: "INTEGER" }, line: { type: "STRING" } },
    required: ["id", "line"],
  },
};

const isConnected = () => mongoose.connection.readyState === 1;

// What Gemini gets of a ball. The template says what happened, after the two names.
const dataOf = (ball, id) => ({
  id,
  bowler: ball.bowler,
  batter: ball.batter,
  result: ball.commentary.slice(ball.commentary.indexOf(": ") + 2),
});

const readGroup = async (number) => {
  const group = [];
  // A group can begin in one match and end in the next one, and then the balls come in two parts.
  for await (const balls of ballsAfter(DEMO, number * SIZE)) {
    group.push(...balls.slice(0, SIZE - group.length));
    if (group.length === SIZE) break;
  }
  return group;
};

const publicLine = ({ seq, sequence, source, text }) => ({ seq, sequence, source, text });

/** The AI lines of a match. The other balls have only their template. */
const readLines = async (id) => {
  const match = await Match.findById(id).select(["seqOffset", "deliveryCount"]).lean();
  if (!match) return null;
  if (!Number.isInteger(match.seqOffset)) return [];
  const first = Math.floor(match.seqOffset / SIZE);
  const last = Math.floor((match.seqOffset + match.deliveryCount) / SIZE);
  const groups = await LineBatch.find({ _id: { $gte: first, $lte: last }, isDone: true })
    .sort({ _id: 1 })
    .lean();
  return groups
    .flatMap(({ lines }) => lines)
    .filter((line) => line.source === "ai" && String(line.match) === String(id))
    .map(publicLine);
};

/** Puts the AI lines into balls from balls.js that follow each other. The others are unchanged. */
const addLines = async (balls) => {
  if (balls.length === 0) return balls;
  const groupOf = ({ seq }) => Math.floor((seq - 1) / SIZE);
  const range = { $gte: groupOf(balls[0]), $lte: groupOf(balls.at(-1)) };
  const groups = await LineBatch.find({ _id: range, isDone: true }).lean();
  const good = groups.flatMap(({ lines }) => lines).filter(({ source }) => source === "ai");
  const texts = new Map(good.map(({ seq, match, text }) => [`${match}:${seq}`, text]));
  return balls.map((ball) => {
    // With the match, because balls of ordinary matches have the same numbers.
    const text = texts.get(`${ball.matchId}:${ball.seq}`);
    return text ? { ...ball, commentary: text, commentarySource: "ai" } : ball;
  });
};

// Tests pass their own functions and times.
const createCommentator = ({
  publish,
  countViewers,
  ask = gemini.ask,
  isReady = () => gemini.isReady(MODELS),
  take = takeCall,
  summarize = createSummarizer(),
  lookEvery = LOOK_EVERY,
  leaveToOthers = LEAVE_TO_OTHERS,
  retryAfter = 2000,
  logError = (line) => console.error(line),
}) => {
  let newest = null; // the last group that this server has dealt with
  let isLooking = false;
  let isAsked = false;
  let isOver = false;
  const working = new Set(); // promises of the groups in work
  let endAll;
  const stopped = new Promise((resolve) => {
    endAll = resolve;
  });
  // Both end early if the server stops.
  const wait = (time) =>
    Promise.race([new Promise((resolve) => setTimeout(resolve, time).unref()), stopped]);
  const unlessStopped = (promise) => Promise.race([promise, stopped]);

  // Returns the lines that Gemini wrote, by the number of the ball in the group, or why not.
  const askGemini = async (balls) => {
    const data = balls.map((ball, index) => dataOf(ball, index + 1));
    let reason = "Gemini failed";
    for (let attempt = 1; attempt <= 2 && !isOver; attempt++) {
      if (!(await take("commentary"))) return { reason: "daily share used up" };
      try {
        const answer = ask({
          ...{ instruction: INSTRUCTION, data, schema: SCHEMA, timeout: TIMEOUT },
          ...{ maxTokens: 900, temperature: 0.9, models: MODELS },
        });
        const reply = await unlessStopped(answer);
        if (isOver) break;
        if (!Array.isArray(reply)) return { reason: "not usable" };
        return { lines: new Map(reply.map((entry) => [entry?.id, entry?.line])) };
      } catch (error) {
        if (error?.name !== "GeminiError") throw error;
        reason = `Gemini ${error.message}`;
        if (error.message === "Paused") break;
      }
      await wait(retryAfter); // it is often overloaded for a moment only
    }
    return { reason: isOver ? "the server stopped" : reason };
  };

  const send = (lines) => {
    const good = lines.filter(({ source }) => source === "ai");
    const matches = [...new Set(good.map(({ match }) => String(match)))];
    for (const matchId of matches) {
      const own = good.filter(({ match }) => String(match) === matchId).map(publicLine);
      const message = { type: "commentary", matchId, lines: own };
      publish(DEMO, message);
      publish(matchId, message);
    }
  };

  const write = async (number, hasViewers) => {
    const balls = await readGroup(number);
    if (balls.length < SIZE) return;
    try {
      await LineBatch.create({ _id: number }); // the claim
    } catch (error) {
      if (error?.code !== DUPLICATE_KEY) throw error;
      // Another server writes these lines. Its viewers have them, but ours do not.
      for (let i = 0; i < 20 && hasViewers && !isOver && isConnected(); i++) {
        await wait(lookEvery / 2);
        const group = await LineBatch.findById(number).lean();
        if (group?.isDone) return send(group.lines);
      }
      return;
    }

    const { lines, reason } = hasViewers ? await askGemini(balls) : { reason: "nobody was watching" };
    const ids = [...new Set(balls.map(({ matchId }) => matchId))];
    const matches = await Match.find({ _id: { $in: ids } }).select("seqOffset").lean();
    const offsets = new Map(matches.map(({ _id, seqOffset }) => [String(_id), seqOffset]));
    const result = balls.map((ball, index) => {
      const line = lines?.get(index + 1);
      const problem = lines ? problemOfLine(line, ball) : reason;
      return {
        ...{ seq: ball.seq, sequence: ball.seq - offsets.get(ball.matchId), match: ball.matchId },
        ...(problem === null
          ? { source: "ai", text: line.trim() }
          : { source: "template", text: ball.commentary, reason: lines ? `refused: ${problem}` : reason }),
      };
    });
    await LineBatch.updateOne({ _id: number }, { $set: { isDone: true, lines: result } });
    send(result);
  };

  const guard = (work) => {
    const promise = work().catch((error) => {
      if (!isOver) logError(`Commentary: the templates stay. ${describeError(error)}`);
    });
    working.add(promise);
    promise.then(() => working.delete(promise));
    return promise;
  };

  // Finds the newest group whose balls are all saved. Older ones that were missed stay as they are.
  const look = async () => {
    const last = await lastDemoSeq();
    const number = Math.floor(last / SIZE) - 1;
    if (number < 0 || number === newest) return;
    newest = number;
    const hasViewers = countViewers() > 0;
    const mustWait = !hasViewers || !isReady();
    guard(async () => {
      if (mustWait) await wait(leaveToOthers);
      if (isOver || !isConnected()) return;
      await write(number, hasViewers);
    });
    guard(async () => {
      if (mustWait) await wait(leaveToOthers);
      if (isOver || !isConnected()) return;
      const balls = await readGroup(number);
      for (const id of new Set(balls.map(({ matchId }) => matchId))) {
        if (isOver) return;
        await unlessStopped(summarize(id, { useAi: hasViewers }));
      }
    });
  };

  const wake = async () => {
    isAsked = true;
    if (isLooking || isOver) return;
    isLooking = true;
    while (isAsked && !isOver) {
      isAsked = false;
      if (isConnected()) await guard(look);
    }
    isLooking = false;
  };

  const timer = setInterval(() => {
    if (countViewers() > 0) wake();
  }, lookEvery);
  timer.unref();

  return {
    wake,
    // Starts nothing more. The promise ends when no group is in work any more. That is soon, because
    // the balls that Gemini has not answered for keep their templates.
    stop: async () => {
      isOver = true;
      clearInterval(timer);
      endAll();
      await Promise.all(working);
    },
  };
};

module.exports = { createCommentator, addLines, readLines, SIZE };
