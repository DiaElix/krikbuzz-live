// Makes an existing user an administrator. There is deliberately no web address
// for this: it can only be run by someone who has the project's .env file.
//   npm run make-admin -- someone@example.com
require("dotenv").config();

const readline = require("node:readline");
const mongoose = require("mongoose");
const connectDB = require("../config/db");
const redact = require("../utils/redact");
const User = require("../models/User");

// Asks a question and gives the answer, or "" if the input ends without one.
const ask = (question, input, output) =>
  new Promise((resolve) => {
    const terminal = readline.createInterface({ input, output });
    terminal.once("close", () => resolve(""));
    terminal.question(question, (answer) => {
      resolve(answer);
      terminal.close();
    });
  });

// Emails are not verified, so the registration date helps to spot an account
// that somebody else made with this email. Tests pass their own input and output.
const confirmInTerminal = async (
  user,
  input = process.stdin,
  output = process.stdout
) => {
  const registered = user.createdAt?.toISOString() ?? "unknown";
  output.write(`User: ${user.email} (registered: ${registered})\n`);
  output.write(`Database: ${mongoose.connection.name}\n`);
  const question = 'Type "yes" to make this user an administrator: ';
  return (await ask(question, input, output)) === "yes";
};

// Returns [succeeded, message]. It changes only the role, and never creates a user.
const makeAdmin = async (email, confirm) => {
  const user = await User.findOne({ email });
  if (!user) return [false, "No user has that email. They must register first."];
  if (user.role === "admin") return [true, "That user is already an administrator."];
  if (!(await confirm(user))) return [false, "Cancelled. Nothing was changed."];

  // Including the email makes sure this is still the account that was confirmed.
  const { matchedCount } = await User.updateOne(
    { _id: user._id, email: user.email },
    { role: "admin" }
  );
  return matchedCount === 1
    ? [true, "Done. That user is now an administrator."]
    : [false, "That user has changed or been deleted. Nothing was changed."];
};

const run = async () => {
  const emails = process.argv.slice(2);
  if (emails.length !== 1 || !emails[0].includes("@")) {
    console.error("Usage: npm run make-admin -- someone@example.com");
    process.exitCode = 1;
    return;
  }

  // Connecting normally creates missing collections and indexes. This command
  // should change nothing except the role.
  mongoose.set({ autoCreate: false, autoIndex: false });
  try {
    await connectDB();
    const [succeeded, message] = await makeAdmin(emails[0], confirmInTerminal);
    console.log(message);
    if (!succeeded) process.exitCode = 1;
  } catch (error) {
    console.error("Could not change the role:", redact(error.message));
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

// Only when started from the terminal, not when loaded by a test.
if (require.main === module) run();

module.exports = { makeAdmin, confirmInTerminal };
