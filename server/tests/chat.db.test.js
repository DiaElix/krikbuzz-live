// The fan chat with a real MongoDB on this computer. Skipped unless TEST_MONGODB_URI is set,
// and it refuses any address that is not local. It must be a replica set, see
// simulator.db.test.js. Gemini is never asked: "moderate" pretends its answers.
const { newId } = require("./setup");
const { getTestMongoUri } = require("./localMongo");
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const { WebSocket } = require("ws");
const errorHandler = require("../middleware/errorHandler");
const User = require("../models/User");
const Match = require("../models/Match");
const ChatMessage = require("../models/ChatMessage");
const { createToken } = require("../utils/token");
const { prepareSimulator } = require("../scripts/prepareSimulator");
const { playTurn } = require("../simulator/playTurn");
const { createLive } = require("../realtime/live");
const { createModerator } = require("../services/moderation");
const { saveMessage, readMessages } = require("../services/chat");

const uri = getTestMongoUri(); // stops here if the address is not local
const skip = uri ? false : "set TEST_MONGODB_URI to a local MongoDB to run";
const name = `chattest_${newId()}`;
const app = express();
let server;
let base;
let live;
let match;
let now = Date.now();
let gemini; // the pretended answer
let start; // how many messages the demo's room had before the test

const play = async () => {
  now += 60000;
  await playTurn({ clock: () => now, random: () => 0.5 });
  live.wake();
};
const newFan = async (fanName) => {
  const _id = newId();
  const email = `${_id}@example.com`;
  // Not through the model, because hashing a password for each fan would be slow.
  await User.collection.insertOne({ _id, name: fanName ?? email, email, role: "user" });
  return { _id: String(_id), email, token: createToken(_id) };
};
const send = async (fan, text, { id = "demo", body = { text } } = {}) => {
  const response = await fetch(`${base}/api/matches/${id}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(fan && { Authorization: `Bearer ${fan.token}` }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, ...(await response.json()) };
};
const read = async (query = "", id = "demo") => {
  const response = await fetch(`${base}/api/matches/${id}/chat${query}`);
  return { status: response.status, ...(await response.json()) };
};
const until = async (condition, what) => {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Never happened: ${what}`);
};
const watch = async (since = 0, id = "demo") => {
  const socket = new WebSocket(`${base.replace("http", "ws")}/ws?matchId=${id}&since=${since}`);
  const viewer = { socket, chat: [], balls: [], all: [] };
  socket.on("message", (data) => {
    const message = JSON.parse(data);
    viewer.all.push(message);
    if (message.type === "chat") viewer.chat.push(message.message);
    if (message.type === "ball") viewer.balls.push(message);
  });
  await once(socket, "open");
  return viewer;
};
const saved = async () => (await ChatMessage.countDocuments({ room: "demo" })) - start;
const latest = async (count) => (await read()).messages.slice(-count);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const textsOf = (messages) => messages.map(({ text }) => text);

test.before(async () => {
  if (skip) return;
  await mongoose.connection.openUri(uri, { dbName: name, directConnection: true });
  await Promise.all([User, Match].map((Model) => Model.init()));
  assert.ok(await prepareSimulator({ confirm: async () => true, log: () => {} }));
  live = createLive();
  app.locals.live = live;
  app.locals.moderate = createModerator({ ask: () => gemini() });
  app.use(express.json());
  app.use("/api/matches", require("../routes/matchRoutes"));
  app.use(errorHandler);
  server = http.createServer(app).listen(0, "127.0.0.1");
  server.on("upgrade", live.handleUpgrade);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
  await play();
  match = String((await Match.findOne({ isDemo: true }))._id);
});
test.beforeEach(async () => {
  if (skip) return;
  gemini = async () => ({ abusive: false });
  start = await ChatMessage.countDocuments({ room: "demo" });
});
test.after(async () => {
  if (skip) return;
  await live?.close();
  server?.close();
  server?.closeAllConnections();
  if (mongoose.connection.name === name) await mongoose.connection.dropDatabase();
  await mongoose.connection.close();
});

test("a message is saved and sent live to everyone in the match", { skip }, async () => {
  const [asha, ravi] = [await newFan("Asha"), await newFan("Ravi")];
  const viewers = [await watch(), await watch(0, match)];
  await until(() => viewers.every(({ balls }) => balls.length > 0), "the viewers are ready");
  const first = await send(asha, "  what a\n shot \u202e ");
  assert.equal(first.status, 201);
  const { _id, createdAt, ...rest } = first.message;
  assert.ok(_id && Date.parse(createdAt));
  assert.deepEqual(rest, {
    ...{ seq: start + 1, matchId: match, userId: asha._id },
    ...{ name: "Asha", text: "what a shot" },
  });
  assert.equal((await send(ravi, "kill it", { id: match })).message.seq, start + 2);

  for (const viewer of viewers) {
    await until(() => viewer.chat.length === 2, "both messages arrive");
    assert.deepEqual(viewer.chat[0], first.message);
    assert.deepEqual(textsOf(viewer.chat), ["what a shot", "kill it"]);
    viewer.socket.close();
  }
  assert.deepEqual(await latest(2), viewers[0].chat);
  assert.deepEqual((await read("", match)).messages, (await read()).messages);
});

test("who may write, and what", { skip }, async () => {
  const fan = await newFan("Asha");
  assert.equal((await send(null, "hello")).status, 401);
  assert.equal((await send({ token: "x" }, "hello")).status, 401);
  for (const text of ["", "   \n ", "\u200b\u200d", "\u2800", 5, null, ["a"], { $gt: "" }]) {
    assert.equal((await send(fan, text)).status, 400, JSON.stringify(text));
  }
  assert.equal((await send(fan, "", { body: [] })).status, 400);
  assert.equal((await send(fan, "a".repeat(281))).status, 400);
  assert.equal((await send(fan, "hello", { id: String(newId()) })).status, 404);
  assert.equal((await send(fan, "hello", { id: "nonsense" })).status, 400);
  assert.equal(await saved(), 0);
  // None of these used up the limit.
  assert.equal((await send(fan, "🏏".repeat(280))).status, 201);
  assert.equal((await read("?since=x")).status, 400);
  assert.equal((await read("", String(newId()))).status, 404);
});

test("of 6 messages sent at once, 5 are accepted", { skip }, async () => {
  const [fan, other] = [await newFan("Asha"), await newFan("Ravi")];
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => send(fan, `message ${i}`)));
  const statuses = results.map(({ status }) => status).sort();
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
  const wait = Number(results.find(({ status }) => status === 429).headers.get("retry-after"));
  assert.ok(wait >= 1 && wait <= 10);
  assert.deepEqual((await latest(5)).map(({ seq }) => seq), range(start + 1, start + 5));
  assert.equal((await send(other, "hello")).status, 201); // everyone has their own limit
});

test("abuse gets 422, is never stored or sent, and counts for the limit", { skip }, async () => {
  const fan = await newFan("Asha");
  const viewer = await watch();
  const abuse = ["you are an idiot", "ch*tiya", "मादरचोद", "f u c k"];
  for (const text of abuse) {
    const { status, message } = await send(fan, text);
    assert.equal(status, 422);
    assert.ok(!message.includes(text));
  }
  gemini = async () => ({ abusive: true });
  assert.equal((await send(fan, "something that only Gemini understands")).status, 422);
  gemini = async () => ({ abusive: false });
  assert.equal((await send(fan, "what a shot")).status, 429);
  assert.equal(await saved(), 0);
  assert.equal((await send(await newFan("Ravi"), "well played")).status, 201);
  await until(() => viewer.chat.length > 0, "the good message arrives");
  assert.deepEqual(textsOf(viewer.chat), ["well played"]);
  viewer.socket.close();
});

test("chat goes on when Gemini fails, and never shows an email address", { skip }, async () => {
  const fan = await newFan(); // the name is the email address
  gemini = async () => {
    throw new Error("down");
  };
  const { status, message } = await send(fan, "bowled him");
  assert.deepEqual([status, message.name], [201, "Fan"]);
  assert.equal((await send(fan, "chutiya")).status, 422);
  assert.ok(!JSON.stringify(await read()).includes(fan.email));
});

test("HTML is kept as plain text", { skip }, async () => {
  const text = '<img src=x onerror="alert(1)"> <b>six</b> & out';
  assert.equal((await send(await newFan("Asha"), text)).message.text, text);
});

test("nothing is missing or repeated after a reconnect", { skip }, async () => {
  const values = { match, user: newId(), name: "Asha" };
  const say = (text) =>
    saveMessage("demo", { ...values, text }, (message) =>
      live.publish("demo", { type: "chat", matchId: match, message })
    );
  const viewer = await watch();
  await Promise.all(Array.from({ length: 30 }, (_, i) => say(`a${i}`)));
  await until(() => viewer.chat.length === 30, "the first messages arrive");
  viewer.socket.terminate();
  await Promise.all(Array.from({ length: 120 }, (_, i) => say(`b${i}`)));

  const again = await watch();
  const got = [...viewer.chat];
  for (let hasMore = true; hasMore; ) {
    const page = await read(`?since=${got.at(-1).seq}`);
    got.push(...page.messages);
    hasMore = page.hasMore;
  }
  await say("c");
  await until(() => again.chat.length === 1, "the live message arrives");
  got.push(...again.chat);
  assert.deepEqual(got.map(({ seq }) => seq), range(start + 1, start + 151));
  assert.equal(new Set(textsOf(got)).size, 151);
  again.socket.close();

  const { messages } = await read(); // what a new fan sees
  assert.deepEqual([messages.length, messages[0].seq, messages.at(-1).text], [50, start + 102, "c"]);
});

test("another server can write into the same room", { skip }, async () => {
  const values = { match, user: newId(), name: "Asha", text: "hello" };
  await saveMessage("demo", values);
  await ChatMessage.create({ ...values, room: "demo", seq: start + 2 }); // by another server
  assert.equal((await saveMessage("demo", values)).seq, start + 3);
});

test("chat does not delay or change the balls", { skip }, async () => {
  const fan = await newFan("Asha");
  let answer;
  gemini = () => new Promise((resolve) => (answer = resolve)); // very slow
  const viewer = await watch();
  await until(() => viewer.balls.length > 0, "the saved balls arrive");
  const sending = send(fan, "what a shot");
  await until(() => answer, "Gemini is asked");
  const before = viewer.balls.length;
  await play();
  await until(() => viewer.balls.length === before + 1, "the ball arrives while Gemini thinks");
  answer({ abusive: false });
  assert.equal((await sending).status, 201);
  await until(() => viewer.chat.length === 1, "the message arrives");

  const { balls } = await (await fetch(`${base}/api/matches/demo/balls`)).json();
  assert.deepEqual(viewer.balls, balls.map((ball) => ({ type: "ball", ...ball })));
  const update = viewer.all.find(({ type }) => type === "chat");
  assert.deepEqual(Object.keys(update).sort(), ["matchId", "message", "type"]); // no "seq"
  viewer.socket.close();
});

test("each match has its own room, and the demo matches share one", { skip }, async () => {
  const old = await Match.collection.insertOne({ isDemo: false, status: "completed" });
  const id = String(old.insertedId);
  assert.equal((await send(await newFan("Asha"), "an old match", { id })).message.seq, 1);
  assert.equal(await saved(), 0);
  assert.deepEqual(textsOf((await readMessages(id)).messages), ["an old match"]);
});
