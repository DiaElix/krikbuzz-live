
require("dotenv").config();

const http = require("node:http");
const { once } = require("node:events");
const express = require("express");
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

// Start server after connecting to MongoDB
const startServer = async () => {
  try {
    checkJwtSecret(); // before connecting, so a bad setting stops the server early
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
  } catch (error) {
    console.error("Server startup failed:", redact(error.message));
    process.exit(1);
  }
};

startServer();
