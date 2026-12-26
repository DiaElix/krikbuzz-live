// Sends the balls of a match over WebSocket:
//   /ws?matchId=<ID or "demo">&since=<seq>
//
// The viewer sends nothing. It first gets every ball after "since", in order, and then each
// new ball. Every ball is one message: { "type": "ball", "seq": 123, ... }, as in
// GET /api/matches/:id/balls. To reconnect, open the address again with the last seq.
//
// Between the balls there can be other messages. They have no "seq" at the top:
//   { "type": "leaderboard", "matchId", "leaderboard" }
//   { "type": "commentary", "matchId", "lines": [{ "seq", "text", ... }] }, the AI commentary of
//   balls that were sent before
//   { "type": "chat", "matchId", "message": { "seq", "name", "text", ... } }, where the seq
//   only counts chat messages. Missed ones are in GET /api/matches/:id/chat?since=
//
// HOW NO BALL IS LOST OR REPEATED: one feed reads the new demo balls for all viewers, and
// "feed.last" is the seq up to which it has sent them. A new viewer is given the saved balls
// from the database first. It joins the feed only if the feed did not move while it was
// reading, so it has everything up to feed.last. From then on it gets every ball of the
// feed, except those with a seq that it has already.
//
// SEVERAL SERVERS: each server's feed looks into the database twice a second while it has
// viewers, and at once if its own simulator saved a ball.
const { WebSocketServer, WebSocket } = require("ws");
const Match = require("../models/Match");
const describeError = require("../utils/describeError");
const closeSoon = require("./closeSoon");
const { DEMO, ballsAfter, lastDemoSeq, readSince } = require("../services/balls");

const LIMITS = {
  connections: 2000, // in this server
  messageBytes: 1024,
  pollEvery: 500, // milliseconds, like all times here
  retryAfter: 1000,
  pingEvery: 30000,
  waitingBytes: 1024 * 1024, // not yet sent to a viewer who is too slow
  leaveWithin: 800,
  refuseWithin: 1000,
};
const GOING_AWAY = 1001;
const REFUSED = 1008;
const TRY_LATER = 1013;
const MATCH_ID = /^[0-9a-f]{24}$/i;

const queryOf = (url) => new URLSearchParams(url.split("?").slice(1).join("?"));
// Other requests for /ws use the messages described in socket.js.
const isBallRequest = ({ url }) => queryOf(url).has("matchId");

const matchExists = async (id) => Boolean(await Match.exists({ _id: id }));

// Tests pass their own functions and limits.
const createBallStream = ({
  readBalls = ballsAfter,
  readLast = lastDemoSeq,
  exists = matchExists,
  limits,
  logError = (line) => console.error(line),
} = {}) => {
  const most = { ...LIMITS, ...limits };
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: most.messageBytes,
    perMessageDeflate: false,
  });
  const viewers = new Set(); // everyone who is connected
  const live = new Set(); // those who have caught up with the feed
  const working = new Set(); // promises of database work
  let feed = null;
  let isClosing = false;

  const log = (error) => {
    try {
      logError(`Ball stream: ${error?.isDamage ? "a saved ball is missing" : describeError(error)}`);
    } catch {
      // Logging is unavailable.
    }
  };
  const track = (promise) => {
    working.add(promise);
    promise.finally(() => working.delete(promise)).catch(() => {});
    return promise;
  };

  // ---- The feed ----

  const passOn = (ball) => {
    const text = JSON.stringify({ type: "ball", ...ball }); // once for all viewers
    for (const viewer of live) {
      const { socket, id } = viewer;
      if (ball.seq <= viewer.last || (id !== DEMO && id !== ball.matchId)) continue;
      viewer.last = ball.seq;
      if (socket.bufferedAmount > most.waitingBytes) socket.terminate(); // it can come back
      else if (socket.readyState === WebSocket.OPEN) socket.send(text, () => {});
    }
  };

  const look = async (own) => {
    for await (const balls of readBalls(DEMO, own.last)) {
      for (const ball of balls) {
        if (own.isOver) return;
        // If a match was deleted by hand, its balls are gone for good.
        own.last = ball.seq;
        passOn(ball);
      }
    }
  };
  // Never two looks at once, or a ball could be sent twice.
  const lookNext = (own) => {
    const result = own.looking.then(() => look(own));
    own.looking = result.catch(() => {});
    return track(result);
  };

  const run = async (own) => {
    let isFailing = false;
    while (!own.isOver) {
      own.isWoken = false;
      let wait = most.pollEvery;
      try {
        await lookNext(own);
        isFailing = false;
      } catch (error) {
        if (!isFailing) log(error);
        isFailing = true;
        wait = most.retryAfter;
      }
      if (own.isOver || own.isWoken) continue;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, wait);
        own.endPause = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  };

  const startFeed = () => {
    if (feed) return feed;
    const own = { last: 0, isOver: false, isWoken: false, looking: Promise.resolve(), endPause() {} };
    own.ready = track(readLast()).then((last) => {
      own.last = last;
      run(own);
    });
    own.ready.catch(() => {
      if (feed === own) feed = null; // the next viewer tries again
    });
    feed = own;
    return own;
  };
  const stopFeed = () => {
    if (!feed) return;
    feed.isOver = true;
    feed.endPause();
    feed = null;
  };

  // ---- Viewers ----

  const refuse = (socket, code, closeCode = REFUSED) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: "error", code }), () => {});
    closeSoon(socket, closeCode, code, most.refuseWithin);
  };
  const isOpen = ({ socket }) => socket.readyState === WebSocket.OPEN;

  // Sends saved balls, and waits after each batch until the viewer's connection took it.
  const sendSaved = async (viewer) => {
    for await (const balls of readBalls(viewer.id, viewer.last, () => isOpen(viewer))) {
      let sent;
      for (const ball of balls) {
        if (!isOpen(viewer)) return;
        viewer.last = ball.seq;
        sent = new Promise((resolve) => {
          viewer.socket.send(JSON.stringify({ type: "ball", ...ball }), resolve);
        });
      }
      await sent;
    }
  };

  const welcome = async (viewer) => {
    if (viewer.id !== DEMO && !(await exists(viewer.id))) {
      return refuse(viewer.socket, "match_not_found");
    }
    if (!isOpen(viewer)) return;
    const own = startFeed();
    await own.ready;
    for (let seen; isOpen(viewer) && seen !== own.last; ) {
      seen = own.last;
      await sendSaved(viewer);
    }
    // Nothing can happen between the last comparison and this.
    if (isOpen(viewer)) live.add(viewer);
  };

  sockets.on("connection", (socket, { url }) => {
    const query = queryOf(url);
    const id = query.get("matchId").toLowerCase();
    const since = readSince(query.get("since") ?? undefined);
    const viewer = { socket, id, last: since, isAlive: true };
    socket.on("error", () => {}); // "ws" closes the connection afterwards
    socket.on("pong", () => (viewer.isAlive = true));
    if (id !== DEMO && !MATCH_ID.test(id)) return refuse(socket, "invalid_match_id");
    if (since === null) return refuse(socket, "invalid_since");

    viewers.add(viewer);
    socket.on("close", () => {
      viewers.delete(viewer);
      live.delete(viewer);
      if (viewers.size === 0) stopFeed(); // nobody is left, so nothing is read any more
    });
    track(welcome(viewer)).catch((error) => {
      log(error);
      refuse(socket, "unavailable", TRY_LATER);
    });
  });

  // Finds connections that were lost without a word.
  const heartbeat = setInterval(() => {
    for (const viewer of viewers) {
      if (!viewer.isAlive) {
        viewer.socket.terminate();
      } else if (isOpen(viewer)) {
        viewer.isAlive = false;
        viewer.socket.ping(() => {});
      }
    }
  }, most.pingEvery);
  heartbeat.unref();

  // The steps of a shutdown are the same as in socket.js.
  return {
    handleUpgrade: (req, socket, head) => {
      socket.on("error", () => {});
      if (isClosing || sockets.clients.size >= most.connections) {
        return socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      }
      sockets.handleUpgrade(req, socket, head, (viewer) => sockets.emit("connection", viewer, req));
    },
    wake: () => {
      if (!feed) return;
      feed.isWoken = true;
      feed.endPause();
    },
    // Everyone gets this at once, also those who are still catching up on balls.
    publish: (id, message) => {
      const text = JSON.stringify(message);
      for (const viewer of viewers) {
        if (viewer.id === id && isOpen(viewer)) viewer.socket.send(text, () => {});
      }
    },
    countViewers: () => viewers.size,
    refuseNew: () => {
      isClosing = true;
    },
    finish: async () => {
      if (feed) await lookNext(feed).catch(() => {});
      stopFeed();
    },
    abandon: stopFeed,
    close: async () => {
      isClosing = true;
      clearInterval(heartbeat);
      stopFeed();
      const closed = new Promise((resolve) => sockets.close(resolve));
      for (const socket of sockets.clients) socket.close(GOING_AWAY, "server_closing");
      const timer = setTimeout(() => {
        for (const socket of sockets.clients) socket.terminate();
      }, most.leaveWithin);
      await closed;
      clearTimeout(timer);
      await Promise.allSettled(working);
    },
  };
};

module.exports = { createBallStream, isBallRequest };
