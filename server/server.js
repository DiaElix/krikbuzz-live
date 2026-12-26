
require("dotenv").config();

const http = require("node:http");
const { once } = require("node:events");
const { tracingChannel } = require("node:diagnostics_channel");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const connectDB = require("./config/db");
const notFound = require("./middleware/notFound");
const errorHandler = require("./middleware/errorHandler");
const servePage = require("./middleware/servePage");
const corsOptions = require("./config/cors");
const redact = require("./utils/redact");
const { checkJwtSecret } = require("./utils/token");
const authRoutes = require("./routes/authRoutes");
const teamRoutes = require("./routes/teamRoutes");
const matchRoutes = require("./routes/matchRoutes");


const User = require("./models/User");
const Team = require("./models/Team");
const Player = require("./models/Player");
const Match = require("./models/Match");
const Innings = require("./models/Innings");
const Delivery = require("./models/Delivery");
const Commentary = require("./models/Commentary");


// True or false, and off if it is empty. Any other text could be a mistake, so the server stops
// instead of guessing. The message does not repeat the text.
const readSwitch = (name) => {
  const setting = process.env[name] ?? "";
  if (!["", "true", "false"].includes(setting)) throw new Error(`${name} must be true or false`);
  return setting === "true";
};

const app = express();
// Behind a proxy, every request seems to come from the same address. On a host with exactly one
// proxy, TRUST_PROXY=1 makes req.ip the visitor's address again. For Render, see clientAddress.js.
app.set("trust proxy", Number(process.env.TRUST_PROXY) || false);

// Middleware
app.use(cors(corsOptions()));
app.use(express.json());

// The web page, if this server sends it. Otherwise "/" only says that the server runs.
if (readSwitch("SERVE_CLIENT")) app.use(servePage());

// Test route
app.get("/", (req, res) => {
  res.json({
    message: "Welcome to Krikbuzz Live API!",
    status: "Backend is running",
  });
});

// Only says that this server answers. It does not ask the database.
app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/auth", authRoutes);
app.use("/api/teams", teamRoutes);
app.use("/api/matches", matchRoutes);

// These must stay after all routes. Express runs them in this order.
app.use(notFound);
app.use(errorHandler);

// Milliseconds. Requests and the ball being played are finished at the same time. A ball that
// is certainly saved is then sent to the viewers. After all that, the database and the
// viewers' connections are closed. SHUTDOWN_DEADLINE limits all of it together.
const REQUEST_DEADLINE = 5000;
const TURN_DEADLINE = 5000;
const HELPERS_DEADLINE = 1000; // scoring predictions and AI texts, beside the last ball
const LAST_BALL_DEADLINE = 1000; // realtime/socket.js divides it into reading and sending
const CLOSE_DEADLINE = 1000;
const SHUTDOWN_DEADLINE = 7000;
const SAME_KEY_PRESS = 500;

// Returns whether "work" succeeded in time. Never rejects.
const finishes = (work, deadline) =>
  Promise.race([
    Promise.resolve().then(work).then(() => true, () => false),
    new Promise((resolve) => setTimeout(() => resolve(false), deadline)),
  ]);

// Express reports here when each handler starts, and when the promise it returned has
// ended. See "Diagnostics" in the documentation of the "router" package.
const handlerEvents = tracingChannel("express.router.request");

// Notes which requests are not finished. Must be called before the server listens.
//
// A request is finished when its answer was sent or its connection was lost, AND all its
// handlers have ended. The first alone is not enough: if a client leaves, its handler
// still uses the database.
//
// RULE FOR HANDLERS: await all database work, or return its promise. Work that is started
// and left alone cannot be seen here, so the database could close before it is done.
//
// server.close() alone is not enough either: it also waits for connections that a browser
// keeps open after its answer, and still accepts new requests on them.
const trackRequests = (server) => {
  const unfinished = new Set();
  const requests = new WeakMap(); // finds a request by its response
  let isClosing = false;
  let onEmpty = () => {};

  const update = (request) => {
    if (request.isOpen || request.handlers.size > 0) {
      unfinished.add(request);
    } else if (unfinished.delete(request) && unfinished.size === 0) {
      onEmpty();
    }
  };
  const closeAfterwards = (res) => {
    if (!res.headersSent) res.setHeader("Connection", "close");
  };

  // First, so that no handler has started yet.
  server.prependListener("request", (req, res) => {
    const request = { res, isOpen: true, handlers: new Set() };
    requests.set(res, request);
    update(request);
    if (isClosing) closeAfterwards(res);
    // "close" comes once: after the answer, or when the connection is lost.
    res.once("close", () => {
      request.isOpen = false;
      update(request);
    });
  });

  const handlerEnded = (handler) => {
    const request = requests.get(handler.res);
    if (request?.handlers.delete(handler)) update(request);
  };
  handlerEvents.subscribe({
    start: (handler) => {
      const request = requests.get(handler.res);
      if (!request) return; // from another server
      request.handlers.add(handler);
      update(request);
    },
    // A handler that returned a promise has neither yet, and ends with "asyncEnd".
    end: (handler) => {
      if ("result" in handler || "error" in handler) handlerEnded(handler);
    },
    asyncEnd: handlerEnded,
  });

  // Accepts no new connections. The promise ends when every request is finished.
  const finish = () =>
    new Promise((resolve) => {
      isClosing = true;
      onEmpty = resolve;
      server.close();
      for (const { res } of unfinished) closeAfterwards(res);
      if (unfinished.size === 0) resolve();
    });

  // Returns whether every request was finished in time. The others are cut off.
  return async () => {
    const isDone = await finishes(finish, REQUEST_DEADLINE);
    server.closeAllConnections();
    return isDone;
  };
};

// Ends open requests and the ball being played before the program stops. If the ball needs
// too long, closing the connection usually asks MongoDB to undo it, but not always, and
// nothing here confirms that it was undone. If it was not, MongoDB undoes it by itself
// later, and the demo waits until then. If it was just being saved, it may also have been
// saved. A ball is always saved completely or not at all.
//
// "npm start" can pass Ctrl+C on, so one key press may arrive twice. Signals in the first
// SAME_KEY_PRESS milliseconds therefore count as one. A later one stops the program at once.
//
// Use "npm start" while the simulator is on. With "npm run dev" on Windows, nodemon ends
// the program by force, both when it restarts and on Ctrl+C, so this cannot finish. No
// ball is half saved then, but the demo can pause for up to about 90 seconds.
//
// Viewers get the last ball only if it is certainly saved. If its turn failed or takes too
// long, it may still be saved later, and nobody can know that here. Then nothing more is
// sent. In any case viewers connect again, and load what they miss with the REST API.
const shutDownOnSignals = (finishRequests, simulator, live, helpers) => {
  let isShuttingDown = false;
  let mayForce = false;

  // Returns whether the ball being played was finished in time, saved or not.
  const finishTurn = async () => {
    let isConfirmed = false;
    const isOver = await finishes(async () => {
      isConfirmed = await simulator.stop();
    }, TURN_DEADLINE);
    // Decided only once. If the turn ends later, that changes nothing any more.
    const sendLastBall = async () => {
      if (isOver && isConfirmed) await finishes(() => live.finish(), LAST_BALL_DEADLINE);
      else live.abandon();
    };
    // They use the database too, so they must be done before it is closed. What they leave undone
    // is not lost: predictions are scored later, and the texts stay as they are.
    const stopHelpers = () => Promise.all(helpers.map((helper) => helper.stop()));
    await Promise.all([sendLastBall(), finishes(stopHelpers, HELPERS_DEADLINE)]);
    return isOver;
  };

  // Returns whether everything was finished. What viewers did not get does not count,
  // because it is saved.
  const finishAll = async () => {
    live.refuseNew();
    const [areFinished, isTurnOver] = await Promise.all([finishRequests(), finishTurn()]);
    // Last, because requests, the ball and the last look at it need the database.
    const [, isClosed] = await Promise.all([
      finishes(() => live.close(), CLOSE_DEADLINE),
      finishes(() => mongoose.disconnect(), CLOSE_DEADLINE),
    ]);
    return areFinished && isTurnOver && isClosed;
  };

  const shutDown = async () => {
    let isClean = false;
    try {
      console.log("Shutting down. Press Ctrl+C again to stop at once.");
      await finishes(async () => {
        isClean = await finishAll();
      }, SHUTDOWN_DEADLINE);
      if (!isClean) console.error("Server stopped before everything had finished");
    } finally {
      process.exit(isClean ? 0 : 1);
    }
  };

  const onSignal = () => {
    if (mayForce) process.exit(1);
    if (isShuttingDown) return;
    isShuttingDown = true;
    setTimeout(() => {
      mayForce = true;
    }, SAME_KEY_PRESS);
    shutDown();
  };
  process.on("SIGINT", onSignal); // Ctrl+C
  process.on("SIGTERM", onSignal);
};

// Start server after connecting to MongoDB
const startServer = async () => {
  try {
    checkJwtSecret(); // before connecting, so a bad setting stops the server early
    const usesSimulator = readSwitch("SIMULATOR_ENABLED");
    await connectDB();
    // Wait for the unique email index, which is what stops duplicate accounts.
    // The original error could contain a user's email, so it is not logged.
    await User.init().catch(() => {
      throw new Error("Could not prepare the unique email index");
    });
    // The same for the index that stops two teams sharing a short name.
    await Team.init().catch(() => {
      throw new Error("Could not prepare the unique team index");
    });

    console.log("All database models loaded successfully!");

    console.log({
    User: User.modelName,
    Team: Team.modelName,
    Player: Player.modelName,
    Match: Match.modelName,
    Innings: Innings.modelName,
    Delivery: Delivery.modelName,
    Commentary: Commentary.modelName,
    });

    const PORT = process.env.PORT || 5000;

    let server;
    let live;
    let finishRequests;
    if (usesSimulator) {
      // Not loaded if the simulator is off, because only its match has live updates.
      const { createLive, isLiveRequest } = require("./realtime/live");
      live = createLive();
      app.locals.live = live; // for chat messages
      server = http.createServer({ shouldUpgradeCallback: isLiveRequest }, app);
      server.on("upgrade", live.handleUpgrade);
      finishRequests = trackRequests(server);
    } else {
      server = http.createServer(app);
    }
    server.listen(PORT);
    // Waits for the port to open. Throws if it cannot, for example because another
    // program is using it. Anything that needs a running server belongs after this.
    await once(server, "listening");
    server.on("error", (error) => {
      console.error("Server error:", redact(error.message));
    });
    console.log(`Krikbuzz Live server running on port ${PORT}`);

    if (usesSimulator) {
      const { createSimulator } = require("./simulator"); // not loaded if it is off
      const { keepRunning } = require("./simulator/keepRunning");
      const { createSettler } = require("./services/predictions");
      const { createCommentator } = require("./services/commentator");
      const settler = createSettler({ publish: live.publish });
      const commentator = createCommentator({
        publish: live.publish,
        countViewers: live.countViewers,
      });
      const onTurn = () => {
        live.wake(); // first, so that viewers get the ball at once
        settler.wake();
        commentator.wake();
      };
      const simulator = keepRunning(() => createSimulator({ onTurn }));
      app.locals.simulator = simulator; // for POST /api/matches/:id/simulate
      shutDownOnSignals(finishRequests, simulator, live, [settler, commentator]);
      simulator.start(); // never rejects, and the API does not wait for it
    }
  } catch (error) {
    console.error("Server startup failed:", redact(error.message));
    process.exit(1);
  }
};

startServer();
