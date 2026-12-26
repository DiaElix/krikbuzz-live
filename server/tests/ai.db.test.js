// The AI features with a real MongoDB on this computer. Skipped unless TEST_MONGODB_URI is set,
// and it refuses any address that is not local. It must be a replica set, see
// simulator.db.test.js. Gemini is never asked: its answers are pretended.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");
const Team = require("../models/Team");
const Match = require("../models/Match");
const Innings = require("../models/Innings");
const Delivery = require("../models/Delivery");
const LineBatch = require("../models/LineBatch");
const InningsSummary = require("../models/InningsSummary");
const { createToken } = require("../utils/token");
const { prepareSimulator } = require("../scripts/prepareSimulator");
const { DEMO_TEAMS } = require("../simulator/demoData");
const { playTurn } = require("../simulator/playTurn");
const { takeCall } = require("../services/aiBudget");
const { GeminiError } = require("../services/gemini");
const { createCommentator } = require("../services/commentator");
const { createSummarizer } = require("../services/summaries");

const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const name = `aitest_${newId()}`;
const app = express();
let server;
let base;
let now = Date.now();
let address = 0;

const play = async (random = Math.random) => {
  now += 60000;
  return playTurn({ clock: () => now, random });
};
const CAUGHT = () => 0.963; // an innings then has 10 balls
const down = async () => {
  throw new GeminiError("did not answer in time");
};
const ask = async (question, { id = "demo", token, from = `10.0.0.${++address % 250}`, body = { question } } = {}) => {
  const response = await fetch(`${base}/api/matches/${id}/ask`, {
    method: "POST",
    headers: {
      ...{ "Content-Type": "application/json", "X-Forwarded-For": from },
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, ...(await response.json()) };
};
const get = async (path) => (await fetch(`${base}/api/matches/${path}`)).json();
const until = async (condition, what) => {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Never happened: ${what}`);
};

test.before(async () => {
  if (skip) return;
  await mongoose.connection.openUri(uri, { dbName: name, directConnection: true });
  await Promise.all([User, Match].map((Model) => Model.init()));
  assert.ok(await prepareSimulator({ confirm: async () => true, log: () => {} }));
  app.set("trust proxy", 1);
  app.locals.askOptions = { ask: down, take: async () => true };
  app.use(express.json());
  app.use("/api/matches", require("../routes/matchRoutes"));
  app.use(errorHandler);
  server = http.createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (skip) return;
  server?.close();
  server?.closeAllConnections();
  if (mongoose.connection.name === name) await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

test("before the first ball", { skip }, async () => {
  const none = await ask("What is the score?");
  assert.deepEqual([none.status, none.answer], [200, "The demo match has not started yet, so there is no score."]);
  const [team1, team2] = DEMO_TEAMS.map(({ record }) => record._id);
  const upcoming = await Match.create({ team1, team2, format: "T20", venue: "Test Oval", startTime: new Date() });
  const id = String(upcoming._id);
  assert.match((await ask("Who is the top scorer?", { id })).answer, /^No ball has been bowled yet/);
  assert.match((await ask("Which teams are playing?", { id })).answer, /Demo Comets.*Demo Rockets/);
  assert.deepEqual([await get(`${id}/lines`), await get(`${id}/summaries`)], [{ lines: [] }, { summaries: [] }]);
});

test("what may be asked, and how often", { skip }, async () => {
  for (const question of ["", "  ", 5, null, {}, ["a"], "a".repeat(201)]) {
    assert.equal((await ask(question)).status, 400, JSON.stringify(question));
  }
  assert.equal((await ask("score?", { id: String(newId()) })).status, 404);
  assert.equal((await ask("score?", { id: "nonsense" })).status, 400);
  assert.equal((await ask("score?", { token: "wrong" })).status, 401);

  const statuses = async (options) =>
    (await Promise.all(Array.from({ length: 7 }, () => ask("What is the score?", options)))).map(({ status }) => status).sort();
  const sixOfSeven = [200, 200, 200, 200, 200, 200, 429];
  assert.deepEqual(await statuses({ from: "10.9.9.9" }), sixOfSeven);
  assert.equal((await ask("score?", { from: "10.9.9.8" })).status, 200); // somebody else
  const _id = newId();
  await User.collection.insertOne({ _id, name: "Asha", email: "a@example.com", role: "user" });
  assert.deepEqual(await statuses({ from: "10.9.9.9", token: createToken(_id) }), sixOfSeven);
});

test("20 answers agree with the database", { skip }, async () => {
  // Into the chase, far enough for a wicket and a complete over.
  let match;
  for (let i = 0; i < 600; i++) {
    match = await Match.findById((await play()).match).lean();
    const second = await Innings.findOne({ match: match._id, inningsNumber: 2 }).lean();
    if (match.status === "live" && second?.balls >= 25 && second.wickets > 0 && second.bowler) break;
  }
  const [first, second] = await Innings.find({ match: match._id }).sort({ inningsNumber: 1 }).lean();
  assert.ok(second?.balls >= 25);
  const teams = new Map((await Team.find().lean()).map((team) => [String(team._id), team.name]));
  const nameOf = (id) => DEMO_TEAMS.flatMap(({ players }) => players).find((p) => p._id === String(id)).name;
  // These are worked out by MongoDB, and not with the functions that make the answers.
  const own = { match: match._id, innings: second._id };
  const group = async (key, sums, sort, filter = {}) =>
    Delivery.aggregate([{ $match: { ...own, ...filter } }, { $group: { _id: key, ...sums } }, { $sort: sort }]);
  const sumIf = (condition, value = 1) => ({ $sum: { $cond: [condition, value, 0] } });
  const isWide = { $eq: ["$extraType", "wide"] };
  const batters = await group("$batter", { runs: { $sum: "$runs" }, faced: sumIf({ $not: [isWide] }) }, { runs: -1 });
  const bowlers = await group("$bowler", {
    runs: { $sum: { $add: ["$runs", { $cond: [{ $in: ["$extraType", ["wide", "noBall"]] }, "$extras", 0] }] } },
    wickets: sumIf({ $and: ["$isWicket", { $ne: ["$wicketType", "runOut"] }] }),
    balls: sumIf("$isLegalDelivery"),
  }, { wickets: -1, runs: 1 });
  const lastOut = await Delivery.findOne({ ...own, isWicket: true }).sort({ sequence: -1 }).lean();
  const [stand] = await group(null, { runs: { $sum: { $add: ["$runs", "$extras"] } } }, { _id: 1 }, { sequence: { $gt: lastOut.sequence } });
  const [over] = await group("$overNumber", { runs: { $sum: { $add: ["$runs", "$extras"] } }, bowler: { $first: "$bowler" }, legal: sumIf("$isLegalDelivery") }, { _id: -1 }, { overNumber: { $lt: Math.floor(second.balls / 6) } });
  const [hits] = await group(null, { fours: sumIf({ $eq: ["$runs", 4] }), sixes: sumIf({ $eq: ["$runs", 6] }) }, { _id: 1 });
  const extras = Object.values(second.extras).reduce((sum, value) => sum + value, 0);
  const left = 120 - second.balls;
  const target = first.runs + 1;
  const batting = teams.get(String(second.battingTeam));
  const [top, best] = [batters[0], bowlers[0]];
  const some = (number, one, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;
  assert.equal(over.legal, 6);

  const expected = [
    [
      ...["Who is the top scorer?", nameOf(top._id)],
      // If two are level, only their runs are told.
      some(top.runs, "run") + (batters[1].runs === top.runs ? " each" : ` off ${some(top.faced, "ball")}`),
    ],
    ["Who has the most runs?", nameOf(top._id), some(top.runs, "run")],
    ["What is the score?", batting, `${second.runs} for ${second.wickets}`],
    ["What is the current run rate?", ((second.runs * 6) / second.balls).toFixed(2)],
    ["How many wickets have fallen?", some(second.wickets, "wicket")],
    ["Who is the best bowler?", nameOf(best._id), `${some(best.wickets, "wicket")} for ${some(best.runs, "run")}`],
    ["Who got out last?", nameOf(lastOut.dismissedPlayer)],
    ["What is the current partnership?", ...(stand ? [some(stand.runs, "run")] : [])],
    ["How many extras?", some(extras, "extra")],
    ["How many wides?", some(second.extras.wides, "wide")],
    ["What happened in the last over?", nameOf(over.bowler), some(over.runs, "run"), `over ${over._id + 1}`],
    ["What is the target?", some(target, "run")],
    ["How many runs do they need?", some(target - second.runs, "run"), some(left, "ball")],
    ["What is the required run rate?", (((target - second.runs) * 6) / left).toFixed(2)],
    ["How many balls are left?", some(left, "ball")],
    ["How many fours and sixes?", some(hits.fours, "four"), some(hits.sixes, "six", "sixes")],
    ["Who is batting?", nameOf(second.striker), nameOf(second.nonStriker)].slice(0, stand ? 3 : 1),
    ["What was the score in the first innings?", `${first.runs} for ${first.wickets}`],
    ["Who won the toss?", teams.get(String(match.tossWinner))],
    [`How many runs has ${nameOf(top._id)} scored?`, some(top.runs, "run")],
  ];
  for (const [question, ...parts] of expected) {
    const { status, answer, headers } = await ask(question);
    assert.deepEqual([status, headers.get("x-answer-source")], [200, "facts"], question);
    for (const part of parts) assert.match(answer, new RegExp(`(?<![\\d.])${part}(?!\\d)`), `${question} ${answer}`);
  }
  assert.equal((await ask("score?", { id: String(match._id) })).status, 200); // by its own ID too
  assert.match((await ask("Will it rain?")).answer, /^Sorry/);
});

// A server with viewers. "reply" gets the balls and returns what Gemini answers.
const build = (reply, { viewers = 1, ...options } = {}) => {
  const own = { sent: [], asked: [], errors: [] };
  const geminiAsk = async ({ data }) => {
    own.asked.push(data);
    return reply(data);
  };
  own.commentator = createCommentator({
    publish: (id, message) => id === "demo" && own.sent.push(message),
    countViewers: () => viewers,
    ask: geminiAsk,
    isReady: () => true,
    take: async () => true,
    summarize: async () => {},
    ...{ lookEvery: 20, leaveToOthers: 0, retryAfter: 1 },
    logError: (line) => own.errors.push(line),
    ...options,
  });
  return own;
};
// Plays until a group of 8 balls is complete, and returns its number.
const playGroup = async (random) => {
  for (;;) {
    const { turn } = await play(random);
    if (turn % 8 === 0) return turn / 8 - 1;
  }
};
const lineFor = ({ id, batter, bowler, result }) => ({ id, line: `${bowler} bowls to ${batter}, ${result}` });
const done = async (number) => {
  let group;
  await until(async () => (group = await LineBatch.findById(number).lean())?.isDone, "the group is done");
  return group;
};

test("two servers write each line once, and both send it", { skip }, async () => {
  const servers = [1, 2].map(() => build((data) => data.map(lineFor)));
  for (let round = 0; round < 3; round++) {
    const number = await playGroup();
    servers.forEach(({ commentator }) => commentator.wake());
    const { lines } = await done(number);
    assert.deepEqual(lines.map(({ seq }) => seq), Array.from({ length: 8 }, (_, i) => number * 8 + i + 1));
    for (const line of lines) {
      const ball = await Delivery.findOne({ match: line.match, sequence: line.sequence }).lean();
      assert.ok(ball);
      if (line.source === "template") assert.equal(line.text, ball.commentary);
    }
    await until(() => servers.every(({ sent }) => sent.some((m) => m.lines.some(({ seq }) => seq > number * 8))), "both send them");
  }
  servers.forEach(({ commentator }) => commentator.stop());
  // At the start, they also deal with the group before. No group is ever asked for twice.
  const asked = servers.flatMap(({ asked: own }) => own.map((data) => JSON.stringify(data)));
  assert.ok(asked.length >= 3 && asked.length <= 4);
  assert.equal(new Set(asked).size, asked.length);
  for (const { sent, errors } of servers) {
    const seqs = sent.flatMap(({ lines }) => lines.map(({ seq }) => seq));
    assert.equal(new Set(seqs).size, seqs.length);
    assert.ok(sent.every(({ lines }) => lines.every(({ source }) => source === "ai")));
    assert.deepEqual(errors, []);
  }
  const inOrder = ({ sent }) => sent.flatMap(({ lines }) => lines).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(inOrder(servers[0]), inOrder(servers[1]));
  // GET /balls has the AI line of a ball if there is one, and says so. Every other ball keeps its own.
  const { balls } = await get("demo/balls?since=0");
  const written = new Map(
    (await LineBatch.find({ isDone: true }).lean())
      .flatMap(({ lines }) => lines)
      .filter(({ source }) => source === "ai")
      .map(({ seq, text }) => [seq, text])
  );
  assert.ok(written.size > 0);
  const deliveries = await Delivery.find().select("match sequence commentary").lean();
  const own = new Map(deliveries.map((one) => [`${one.match}:${one.sequence}`, one.commentary]));
  const { seqOffset } = await Match.findById(balls[0].matchId).lean();
  for (const { seq, matchId, commentary, commentarySource } of balls) {
    assert.equal(commentarySource, written.has(seq) ? "ai" : "template");
    if (matchId === balls[0].matchId) {
      assert.equal(commentary, written.get(seq) ?? own.get(`${matchId}:${seq - seqOffset}`));
    }
  }
  // The REST API has the same lines.
  const newest = servers[0].sent.at(-1);
  const { lines } = await get(`${newest.matchId}/lines`);
  for (const line of newest.lines) assert.deepEqual(lines.find(({ seq }) => seq === line.seq), line);
});

test("a group of balls from two matches is written too", { skip }, async () => {
  const own = build((data) => data.map(lineFor));
  for (let found = false; !found; ) {
    now += 60000;
    const number = await playGroup(CAUGHT); // short matches
    own.commentator.wake();
    const { lines } = await done(number);
    assert.equal(lines.length, 8);
    found = new Set(lines.map(({ match }) => String(match))).size === 2;
    if (found) assert.ok(lines.some(({ sequence }) => sequence === 1));
  }
  own.commentator.stop();
});

test("invented lines are refused, and the rest of the group is kept", { skip }, async () => {
  const own = build((data) =>
    data.map((ball) => (ball.id === 3 ? { id: 3, line: "Virat Kohli hits 99 runs!" } : lineFor(ball))).filter(({ id }) => id !== 5)
  );
  const number = await playGroup();
  own.commentator.wake();
  const { lines } = await done(number);
  own.commentator.stop();
  assert.equal(lines[2].source, "template");
  assert.match(lines[2].reason, /^refused: /);
  assert.deepEqual([lines[4].source, lines[4].reason], ["template", "refused: empty"]);
  assert.ok(lines.some(({ source }) => source === "ai"));
  assert.ok(!JSON.stringify(own.sent).includes("Kohli"));
});

test("a server without Gemini leaves the lines to one that has it", { skip }, async () => {
  const broken = build(down, { isReady: () => false, leaveToOthers: 300 });
  const healthy = build((data) => data.map(lineFor));
  const number = await playGroup();
  broken.commentator.wake(); // it is the first one
  await new Promise((resolve) => setTimeout(resolve, 30));
  healthy.commentator.wake();
  const { lines } = await done(number);
  assert.ok(lines.some(({ source }) => source === "ai"));
  // Its own viewers get them too.
  await until(() => broken.sent.some((m) => m.lines.some(({ seq }) => seq > number * 8)), "both send them");
  assert.equal(broken.asked.length, 0);
  [broken, healthy].forEach(({ commentator }) => commentator.stop());
});

test("without Gemini the templates stay, and the balls do not wait", { skip }, async () => {
  const cases = [
    [() => build(down), /did not answer in time/, 2], // tried twice
    [() => build(async () => "nonsense"), /not usable/, 1],
    [() => build(down, { take: async () => false }), /daily share/, 0],
    [() => build(down, { viewers: 0 }), /nobody was watching/, 0],
  ];
  for (const [start, reason, calls] of cases) {
    const own = start(); // not earlier, because each one looks for balls by itself
    const number = await playGroup();
    own.commentator.wake();
    const { lines } = await done(number);
    own.commentator.stop();
    assert.ok(lines.every((line) => line.source === "template" && reason.test(line.reason)), String(reason));
    const sent = own.sent.flatMap((message) => message.lines).filter(({ seq }) => seq > number * 8);
    assert.deepEqual([own.asked.length, sent, own.errors], [calls, [], []]);
  }
  // Gemini never answers: the next 20 balls are played and saved all the same.
  const hangs = build(() => new Promise(() => {}));
  await playGroup();
  assert.equal(hangs.commentator.wake() instanceof Promise, true);
  await until(() => hangs.asked.length === 1, "Gemini is asked");
  const before = await Delivery.countDocuments();
  for (let i = 0; i < 20; i++) await play();
  assert.equal(await Delivery.countDocuments(), before + 20);
  hangs.commentator.stop();
});

test("each innings gets one summary with exactly 3 highlights", { skip }, async () => {
  let id;
  for (;;) {
    const turn = await play(CAUGHT);
    if (turn.isNewMatch) id = turn.match;
    if (id && turn.isMatchOver && turn.match === id) break;
  }
  const template = (await get(`${id}/summaries`)).summaries; // nothing is saved yet
  assert.deepEqual(template.map(({ inningsNumber, source }) => [inningsNumber, source]), [[1, "template"], [2, "template"]]);
  assert.ok(template.every(({ summary, highlights }) => summary && highlights.length === 3));

  let calls = 0;
  const good = async ({ data }) => {
    calls++;
    if (calls === 2) return { summary: "A great innings of 999 runs.", highlights: data.facts.slice(2, 5) };
    return { summary: data.facts[0], highlights: data.facts.slice(2, 5) };
  };
  const servers = [1, 2].map(() => createSummarizer({ ask: good, take: async () => true }));
  await Promise.all(servers.map((summarize) => summarize(id, { useAi: true })));
  await Promise.all(servers.map((summarize) => summarize(id, { useAi: true })));
  assert.equal(calls, 2); // one for each innings
  const saved = await InningsSummary.find({ match: id }).sort({ inningsNumber: 1 }).lean();
  assert.equal(saved.length, 2);
  assert.equal(saved.filter(({ source }) => source === "ai").length, 1); // the invented one is refused
  const { summaries } = await get(`${id}/summaries`);
  const [first] = await Innings.find({ match: id }).sort({ inningsNumber: 1 }).lean();
  assert.match(summaries[0].summary, new RegExp(` on ${first.runs} for ${first.wickets} after`));
  assert.ok(summaries.every(({ highlights }) => highlights.length === 3));
});

test("the last summary can still be read when the next match has started", { skip }, async () => {
  let turn;
  while (!(turn = await play(CAUGHT)).isMatchOver);
  const old = turn.match;
  const of = (summaries) => summaries.map(({ matchId, inningsNumber }) => [matchId, inningsNumber]);
  await play(CAUGHT); // the first ball of the next match
  const { summaries } = await get("demo/summaries");
  assert.deepEqual(of(summaries), [[old, 1], [old, 2]]);
  const own = await Innings.find({ match: old }).sort({ inningsNumber: 1 }).populate("battingTeam", "name").lean();
  assert.deepEqual(summaries.map(({ team }) => team), own.map(({ battingTeam }) => battingTeam.name));
  while (!(turn = await play(CAUGHT)).isInningsOver);
  assert.deepEqual(of((await get("demo/summaries")).summaries), [[turn.match, 1]]);
  assert.equal(turn.match === old, false);
});

test("a server that stops does not wait for Gemini, and its group keeps the templates", { skip }, async () => {
  const number = await playGroup();
  const own = build(() => new Promise(() => {})); // Gemini never answers
  own.commentator.wake();
  await until(() => own.asked.length > 0, "Gemini is asked");
  const start = Date.now();
  await own.commentator.stop();
  assert.ok(Date.now() - start < 1000);
  const { isDone, lines } = await LineBatch.findById(number).lean(); // saved before stop() ends
  assert.equal(isDone, true);
  assert.ok(lines.every(({ source, reason }) => source === "template" && reason === "the server stopped"));
  assert.deepEqual(own.errors, []);
});

test("the daily share is counted for all servers together", { skip }, async () => {
  process.env.AI_ASK_PER_DAY = "5";
  try {
    assert.equal(await takeCall("ask"), true); // so that the record exists
    const results = await Promise.all(Array.from({ length: 12 }, () => takeCall("ask")));
    assert.equal(results.filter(Boolean).length, 4);
  } finally {
    delete process.env.AI_ASK_PER_DAY;
  }
});
