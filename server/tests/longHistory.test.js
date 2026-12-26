// Long histories take turns, and a refused viewer is cut off even without an answer.
require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const net = require("node:net");
const { once } = require("node:events");
const { createTurns } = require("../services/turns");
const { createBallStream } = require("../realtime/ballStream");
const { createLiveUpdates } = require("../realtime/socket");

const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));

test("work is done one after the other, in order, and each gets its result", async () => {
  const { take } = createTurns({ pause: 1, busyPause: 1 });
  let working = 0;
  const order = [];
  const work = (name) => async () => {
    assert.equal(++working, 1);
    order.push(name);
    await wait(5);
    working--;
    return name;
  };
  const results = await Promise.all(["a", "b", "c"].map((name) => take(work(name))));
  assert.deepEqual([results, order], [["a", "b", "c"], ["a", "b", "c"]]);
});

test("two long requests share the turns, so the second does not wait for all of the first", async () => {
  const { take } = createTurns({ pause: 1, busyPause: 1 });
  const order = [];
  const request = async (name) => {
    for (let part = 1; part <= 3; part++) await take(async () => order.push(name + part));
  };
  await Promise.all([request("a"), request("b")]);
  assert.deepEqual(order, ["a1", "b1", "a2", "b2", "a3", "b3"]);
});

test("there is a pause after each turn, and a longer one if others wait", async () => {
  const { take } = createTurns({ pause: 20, busyPause: 120 });
  const times = [];
  const work = async () => times.push(performance.now());
  await Promise.all([take(work), take(work)]);
  await take(work);
  assert.ok(times[1] - times[0] >= 110, "the pause was too short while somebody waited");
  assert.ok(times[2] - times[1] >= 15, "there was no pause");
});

test("an error goes only to whoever asked, and unwanted work is not done", async () => {
  const { take } = createTurns({ pause: 1, busyPause: 1 });
  const broken = take(async () => {
    throw new Error("Lost the connection");
  });
  let isDone = false;
  const unwanted = take(async () => (isDone = true), () => false);
  const good = take(async () => "good");
  await assert.rejects(broken, /Lost the connection/);
  assert.deepEqual([await unwanted, isDone, await good], [null, false, "good"]);
});

// Asks for WebSocket, sends what is given, and never answers when the server closes.
const askRudely = async (t, live, path, sent) => {
  const server = http.createServer().listen(0, "127.0.0.1");
  server.on("upgrade", live.handleUpgrade);
  await once(server, "listening");
  const socket = net.connect(server.address().port, "127.0.0.1");
  t.after(async () => {
    socket.destroy();
    await live.close();
    server.close();
  });
  const client = { text: "" };
  socket.on("data", (data) => (client.text += data));
  const start = performance.now();
  client.ended = once(socket, "end").then(() => performance.now() - start);
  const key = Buffer.alloc(16).toString("base64");
  const lines = [`GET ${path} HTTP/1.1`, "Host: x", "Connection: Upgrade", "Upgrade: websocket"];
  lines.push(`Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13", "", "");
  socket.write(lines.join("\r\n"));
  if (sent) socket.write(sent);
  return client;
};

test("a refused viewer gets the error, and is cut off without an answer", async (t) => {
  const balls = createBallStream({ limits: { refuseWithin: 100 } });
  const updates = createLiveUpdates({ limits: { closeWithin: 100 } });
  // A text message with one letter, "x", as a browser would send it (with an empty mask).
  const wrong = Buffer.from([0x81, 0x81, 0, 0, 0, 0, "x".charCodeAt(0)]);
  for (const [live, path, sent, code] of [
    [balls, "/ws?matchId=nonsense", null, "invalid_match_id"],
    [updates, "/ws", wrong, "invalid_message"],
  ]) {
    const client = await askRudely(t, live, path, sent);
    const time = await Promise.race([client.ended, wait(3000)]);
    assert.ok(time < 3000, `${path} stayed open`);
    assert.ok(time >= 90, `${path} did not give the viewer time to close`);
    assert.match(client.text, new RegExp(`"code":"${code}"`));
  }
});
