
require("dotenv").config();

const http = require("node:http");
const { once } = require("node:events");
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const connectDB = require("./config/db");
const notFound = require("./middleware/notFound");
const errorHandler = require("./middleware/errorHandler");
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


const app = express();

// Middleware
app.use(cors());
app.use(express.json());

// Test route
app.get("/", (req, res) => {
  res.json({
    message: "Welcome to Krikbuzz Live API!",
    status: "Backend is running",
  });
});

app.use("/api/auth", authRoutes);
app.use("/api/teams", teamRoutes);
app.use("/api/matches", matchRoutes);

// These must stay after all routes. Express runs them in this order.
app.use(notFound);
app.use(errorHandler);

// Off unless SIMULATOR_ENABLED is exactly "true". Any other text could be a mistake, so
// the server stops instead of guessing. The message does not repeat the text.
const isSimulatorEnabled = () => {
  const setting = process.env.SIMULATOR_ENABLED ?? "";
  if (!["", "true", "false"].includes(setting)) {
    throw new Error("SIMULATOR_ENABLED must be true or false");
  }
  return setting === "true";
};

const TURN_DEADLINE = 4000; // milliseconds to finish the ball being played
const CLOSE_DEADLINE = 1000; // milliseconds to close the database connection
const SAME_KEY_PRESS = 500; // milliseconds

// Returns whether "work" succeeded in time. Never rejects.
const finishes = (work, deadline) =>
  Promise.race([
    Promise.resolve().then(work).then(() => true, () => false),
    new Promise((resolve) => setTimeout(() => resolve(false), deadline)),
  ]);

// Ends the ball being played before the program stops, after at most 5 seconds. If that
// is too short, closing the connection asks MongoDB to undo the ball. If even that fails,
// MongoDB undoes it by itself later, and the demo waits until then. A ball is always
// saved completely or not at all.
//
// "npm start" can pass Ctrl+C on, so one key press may arrive twice. Signals in the first
// SAME_KEY_PRESS milliseconds therefore count as one. A later one stops the program at once.
//
// On Windows, nodemon ends the program by force when it restarts, so none of this runs.
const shutDownOnSignals = (server, simulator) => {
  let isShuttingDown = false;
  let mayForce = false;

  const shutDown = async () => {
    let isClean = false;
    try {
      console.log("Shutting down. Press Ctrl+C again to stop at once.");
      server.close(); // accepts no new requests
      const isTurnOver = await finishes(() => simulator.stop(), TURN_DEADLINE);
      const isClosed = await finishes(() => mongoose.disconnect(), CLOSE_DEADLINE);
      isClean = isTurnOver && isClosed;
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
    const usesSimulator = isSimulatorEnabled();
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

    const server = http.createServer(app);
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
      const simulator = createSimulator();
      shutDownOnSignals(server, simulator);
      simulator.start(); // never rejects, and the API does not wait for it
    }
  } catch (error) {
    console.error("Server startup failed:", redact(error.message));
    process.exit(1);
  }
};

startServer();
