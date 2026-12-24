// Sends the balls of the demo match to viewers over WebSocket, at the address /ws. This
// only adds to the REST API, which stays the source of truth: a viewer who missed something
// loads it there.
//
// A viewer sends one message, and nothing else:
//   { "type": "subscribe", "match": "demo" }
// or, after losing the connection, also the last ball it has:
//   { "type": "subscribe", "match": "demo", "matchId": "...", "after": 121 }
//
// It gets:
//   subscribed  matchId, lastSequence, missed ({ from, to } or null). Every ball after
//               lastSequence will come as an update. Load the ones up to it with REST, and
//               keep updates that arrive meanwhile until that is done.
//   update      matchId, from, to, deliveries, commentary, commentarySequence, score,
//               scoreSequence. The parts look as in the REST API. Ignore balls you already
//               have. If "from" is after your next ball, load the gap with REST first. A new
//               matchId is a new match, which starts at ball 1. Show the score only if its
//               scoreSequence is not older than the one you show.
//   resync      matchId, lastSequence. The balls after lastSequence cannot be read now.
//               Updates go on from there when they can. REST may also fail until then. It
//               comes right after "subscribed" if this is already so.
//   error       code. The connection is closed after it. "unavailable" (closed with 1013)
//               means that the database does not answer now: try again a little later.
//
// Updates are only about the match of now. A viewer who was away for longer than a whole
// match, or whose server could not reach the database for so long, is not told about that
// match. It is in the REST API: GET /api/matches?isDemo=true lists all of them.
//
// Nothing here needs a login, as in the REST API, and a token is refused like any other
// unknown field. Messages and addresses of viewers are never logged.
const { STATUS_CODES } = require("node:http");
const { WebSocketServer, WebSocket } = require("ws");
const { createFollower } = require("./follower");
const { MAX_SEQUENCE } = require("../controllers/scoreController");

const PATH = "/ws";
const LIMITS = {
  connections: 200, // in this server
  messageBytes: 1024,
  subscribeWithin: 10000, // milliseconds, like all times here
  startWithin: 10000, // how long a viewer waits for the database
  frames: 10, // messages, pings and pongs of one viewer...
  framesWithin: 10000, // ...in this time
  pingEvery: 30000,
  waitingBytes: 64 * 1024, // not yet sent to a viewer who is too slow
  closeWithin: 1000,
};

// Codes from the WebSocket standard
const GOING_AWAY = 1001;
const NOT_TEXT = 1003;
const REFUSED = 1008;
const TRY_LATER = 1013;

const FIELDS = ["type", "match", "matchId", "after"];
const MATCH_ID = /^[0-9a-f]{24}$/i;

// Returns the message, or null if it is not exactly as described above.
const readMessage = (data) => {
  let message;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  if (message === null || typeof message !== "object" || Array.isArray(message)) return null;
  const fields = Object.keys(message);
  if (fields.some((field) => !FIELDS.includes(field))) return null;
  if (message.type !== "subscribe" || message.match !== "demo") return null;
  if (fields.length === 2) return { matchId: null, after: null };
  const { matchId, after } = message;
  const isAfter = Number.isInteger(after) && after >= 0 && after <= MAX_SEQUENCE;
  if (typeof matchId !== "string" || !MATCH_ID.test(matchId) || !isAfter) return null;
  return { matchId: matchId.toLowerCase(), after };
};

// What a viewer who comes back must load. In another match, that is all of it.
const missedBy = ({ matchId, after }, position) => {
  if (matchId === null) return null;
  const from = matchId === position.matchId ? after + 1 : 1;
  return from <= position.lastSequence ? { from, to: position.lastSequence } : null;
};

// Tests pass their own limits, follower and log function.
const createLiveUpdates = ({ limits, follow = createFollower, logError } = {}) => {
  const most = { ...LIMITS, ...limits };
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: most.messageBytes, // a longer message closes the connection with 1009
    maxFragments: 16,
    maxBufferedChunks: 64,
    perMessageDeflate: false, // compression would need much memory for each viewer
    closeTimeout: most.closeWithin, // then the connection is cut off
  });
  const states = new WeakMap(); // connection -> what we know about it
  const interested = new Set(); // asked for the match, and perhaps still wait for the start
  const viewers = new Set(); // get every update
  let isClosing = false;

  const send = (socket, text) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    // The viewer can load what it misses with REST, so nothing is kept for it.
    if (socket.bufferedAmount > most.waitingBytes) return socket.terminate();
    // One lost viewer must not keep the others waiting. It comes back, says which ball it
    // has, and loads the rest with REST.
    try {
      socket.send(text, (error) => {
        if (error) socket.terminate();
      });
    } catch {
      socket.terminate();
    }
  };
  const follower = follow({
    onEvent: (event) => {
      const text = JSON.stringify(event); // once for all viewers
      for (const viewer of viewers) send(viewer, text);
    },
    ...(logError && { logError }),
  });

  const refuse = (socket, code, closeCode = REFUSED) => {
    send(socket, JSON.stringify({ type: "error", code }));
    socket.close(closeCode, code);
  };

  // Returns whether the follower started in time. If it starts or fails later, this viewer
  // hears nothing of it any more, but others may still be waiting for it.
  const startsInTime = (state) =>
    new Promise((resolve) => {
      state.timer = setTimeout(() => resolve(false), most.startWithin);
      follower.start().then(
        () => resolve(true),
        () => resolve(false)
      );
    });

  const subscribe = async (socket, message) => {
    const state = states.get(socket);
    clearTimeout(state.timer);
    interested.add(socket);
    if (!(await startsInTime(state))) return refuse(socket, "unavailable", TRY_LATER);
    if (isClosing || socket.readyState !== WebSocket.OPEN) return;
    // Nothing can happen between these steps, so no ball is missing and none comes twice.
    const position = follower.position();
    const missed = missedBy(message, position);
    send(socket, JSON.stringify({ type: "subscribed", ...position, missed }));
    const problem = follower.problem();
    if (problem) send(socket, JSON.stringify(problem));
    viewers.add(socket);
  };

  // Counts everything that a viewer sends. Returns whether it is still acceptable.
  const isCalm = (socket) => {
    const state = states.get(socket);
    const now = Date.now();
    if (now - state.countedSince >= most.framesWithin) {
      Object.assign(state, { countedSince: now, frames: 0 });
    }
    state.frames++;
    return state.frames <= most.frames;
  };

  sockets.on("connection", (socket) => {
    const timer = setTimeout(() => refuse(socket, "subscribe_timeout"), most.subscribeWithin);
    states.set(socket, { timer, isAlive: true, frames: 0, countedSince: Date.now() });

    // "ws" closes the connection after an error. Without this, it would stop the program.
    socket.on("error", () => {});
    socket.on("message", (data, isBinary) => {
      if (socket.readyState !== WebSocket.OPEN) return; // it is being closed
      if (!isCalm(socket)) return refuse(socket, "too_many_messages");
      if (isBinary) return refuse(socket, "invalid_message", NOT_TEXT);
      const message = readMessage(data);
      if (!message) return refuse(socket, "invalid_message");
      if (interested.has(socket)) return refuse(socket, "already_subscribed");
      subscribe(socket, message);
    });
    for (const event of ["ping", "pong"]) {
      socket.on(event, () => {
        if (event === "pong") states.get(socket).isAlive = true;
        if (!isCalm(socket)) socket.terminate();
      });
    }
    socket.on("close", () => {
      clearTimeout(states.get(socket).timer);
      viewers.delete(socket);
      // Nobody is left, so the database is not read any more.
      if (interested.delete(socket) && interested.size === 0) follower.stop();
    });
  });

  // Finds connections that were lost without a word.
  const heartbeat = setInterval(() => {
    for (const socket of sockets.clients) {
      const state = states.get(socket);
      if (!state.isAlive) {
        socket.terminate();
      } else if (socket.readyState === WebSocket.OPEN) {
        state.isAlive = false;
        socket.ping(() => {});
      }
    }
  }, most.pingEvery);
  heartbeat.unref();

  // Refuses a connection and gives it up. After an upgrade request, Node.js leaves that to
  // us, and does not even notice if the other side closes.
  const answer = (socket, status) => {
    const giveUp = () => socket.destroy();
    const timer = setTimeout(giveUp, most.closeWithin); // if the answer cannot be sent
    socket.once("close", () => clearTimeout(timer));
    socket.once("error", giveUp);
    socket.once("finish", giveUp); // the answer was sent
    const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status]}`, "Connection: close"];
    socket.end([...lines, "Content-Length: 0", "", ""].join("\r\n"));
  };

  return {
    // For the "upgrade" event of an HTTP server.
    handleUpgrade: (req, socket, head) => {
      socket.on("error", () => {});
      if (req.url.split("?")[0] !== PATH) return answer(socket, 404);
      if (sockets.clients.size >= most.connections) return answer(socket, 503);
      // After close(), "ws" also answers with 503.
      sockets.handleUpgrade(req, socket, head, (viewer) => sockets.emit("connection", viewer));
    },
    // Call this after a ball was saved. Without it, viewers get the ball a little later.
    wake: () => follower.wake(),
    // Accepts nobody more, and closes every connection. The promise ends when all of them
    // are closed and no database work is left.
    close: async () => {
      isClosing = true;
      clearInterval(heartbeat);
      const areClosed = new Promise((resolve) => sockets.close(resolve));
      for (const socket of sockets.clients) socket.close(GOING_AWAY, "server_closing");
      await Promise.all([areClosed, follower.stop()]);
    },
  };
};

module.exports = { createLiveUpdates };
