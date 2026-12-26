// The ball stream with pretend saved balls, so that the test decides what happens when.
require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const http = require("node:http");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { createBallStream, isBallRequest } = require("../realtime/ballStream");
const { keepRunning } = require("../simulator/keepRunning");

const MATCH = "a".repeat(24);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));

// "saved.count" is how many balls the pretend database has.
const setUp = async (t, { onRead = async () => {}, ...options } = {}) => {
  const saved = { count: 0, reads: 0 };
  async function* readBalls(id, since) {
    saved.reads++;
    const { count } = saved; // what a real query would see
    await onRead(saved);
    for (let from = since + 1; from <= count; from += 4) {
      yield range(from, Math.min(from + 3, count)).map((seq) => ({ seq, matchId: MATCH }));
    }
  }
  const stream = createBallStream({
    readBalls,
    readLast: async () => saved.count,
    exists: async () => true,
    logError: () => {},
    limits: { pollEvery: 20, retryAfter: 20 },
    ...options,
  });
  const server = http.createServer().listen(0, "127.0.0.1");
  server.on("upgrade", stream.handleUpgrade);
  await once(server, "listening");
  t.after(async () => {
    await stream.close();
    server.close();
  });
  const connect = (query) => {
    const viewer = { seqs: [], others: [] };
    viewer.socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?${query}`);
    viewer.socket.on("message", (data) => {
      const { type, seq } = JSON.parse(data);
      if (type === "ball") viewer.seqs.push(seq);
      else viewer.others.push(type);
    });
    viewer.closed = once(viewer.socket, "close").then(([code]) => code);
    viewer.has = async (last) => {
      for (let i = 0; viewer.seqs.at(-1) !== last; i++) {
        assert.ok(i < 300, `ball ${last} did not come, only ${viewer.seqs}`);
        await wait(10);
      }
    };
    return viewer;
  };
  return { saved, stream, connect };
};

test("only an address with a matchId is for the ball stream", () => {
  assert.ok(isBallRequest({ url: "/ws?matchId=demo&since=3" }));
  for (const url of ["/ws", "/ws?", "/ws?since=3"]) assert.ok(!isBallRequest({ url }), url);
});

test("missed balls come first and in order, then live ones, without any message", async (t) => {
  const { saved, stream, connect } = await setUp(t);
  saved.count = 10;
  const viewer = connect("matchId=demo&since=3");
  await viewer.has(10);
  saved.count = 12;
  stream.wake();
  await viewer.has(12);
  assert.deepEqual([viewer.seqs, viewer.others], [range(4, 12), []]);
});

test("balls saved during every read of the catching up are sent once", async (t) => {
  // A ball is saved while each of the first 30 reads goes on.
  const onRead = async (saved) => {
    if (saved.reads > 30) return;
    saved.count++;
    await wait(3);
  };
  const { saved, connect } = await setUp(t, { onRead });
  saved.count = 5;
  const viewers = [0, 2, 5].map((since) => [since, connect(`matchId=demo&since=${since}`)]);
  for (let i = 0; saved.reads <= 32; i++) {
    assert.ok(i < 300);
    await wait(10);
  }
  for (const [since, viewer] of viewers) {
    await viewer.has(saved.count);
    assert.deepEqual(viewer.seqs, range(since + 1, saved.count));
  }
});

test("a failed read is tried again, and no ball is lost", async (t) => {
  let isBroken = false;
  const onRead = async () => {
    if (isBroken) throw new Error("Lost the connection");
  };
  const { saved, connect } = await setUp(t, { onRead });
  saved.count = 2;
  const viewer = connect("matchId=demo&since=0");
  await viewer.has(2);
  isBroken = true;
  saved.count = 5;
  await wait(100);
  assert.deepEqual(viewer.seqs, [1, 2]);
  isBroken = false;
  await viewer.has(5);
  assert.deepEqual(viewer.seqs, range(1, 5));
});

test("nothing is read after the last viewer has left", async (t) => {
  const { saved, connect } = await setUp(t);
  const viewer = connect("matchId=demo");
  await once(viewer.socket, "open");
  await wait(60);
  viewer.socket.close();
  await viewer.closed;
  await wait(60);
  const { reads } = saved;
  await wait(100);
  assert.equal(saved.reads, reads);
});

test("the last look of a shutdown sends the last ball, and then all are closed", async (t) => {
  const { saved, stream, connect } = await setUp(t, { limits: { pollEvery: 60000 } });
  saved.count = 1;
  const viewer = connect("matchId=demo&since=0");
  await viewer.has(1);
  await wait(50);
  saved.count = 2;
  stream.refuseNew();
  await stream.finish();
  await stream.close();
  assert.equal(await viewer.closed, 1001);
  assert.deepEqual(viewer.seqs, [1, 2]);
});

test("a simulator that ends is started again, until it is stopped", async () => {
  let started = 0;
  const create = () => ({ start: async () => started++, stop: async () => true });
  const quick = keepRunning(create, { retryAfter: 5 });
  quick.start();
  await wait(80);
  assert.ok(started > 2);
  assert.equal(await quick.stop(), true);
  const after = started;
  await wait(30);
  assert.equal(started, after);

  started = 0;
  const slow = keepRunning(create, { retryAfter: 60000 });
  slow.start();
  await wait(10);
  assert.equal(started, 1);
  slow.ensure(); // an admin does not have to wait
  await wait(10);
  assert.equal(started, 2);
  await slow.stop();
});
