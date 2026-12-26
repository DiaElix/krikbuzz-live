const { once } = require("node:events");
const AppError = require("../utils/AppError");
const Match = require("../models/Match");
const { findDemoId } = require("./scoreController");
const { DEMO, ballsAfter, readSince } = require("../services/balls");
const { addLines } = require("../services/commentator");

// Lets the other match routes accept "demo": it becomes the ID of the match that the
// simulator plays, or played last.
const demoToId = async (req, res, next) => {
  if (req.params.id === DEMO) {
    const id = await findDemoId();
    if (!id) throw new AppError(404, "There is no demo match");
    req.params.id = String(id);
  }
  next();
};

// Every ball after ?since=. The demo never ends, so its list can be very long. It is sent
// while it is read, and is never held in memory as a whole. "commentary" is the AI line of a ball
// if there is one, and "commentarySource" says so: "ai" or "template".
const getBalls = async (req, res) => {
  const { id } = req.params;
  const since = readSince(req.query.since);
  if (since === null) {
    const message = "since must be a whole number, 0 or more";
    throw new AppError(400, "Validation failed", { since: message });
  }
  // Mongoose rejects a malformed ID here, and errorHandler sends a 400.
  const exists = id === DEMO ? await findDemoId() : await Match.exists({ _id: id });
  if (!exists) throw new AppError(404, id === DEMO ? "There is no demo match" : "Match not found");

  const batches = ballsAfter(id, since, () => !res.destroyed);
  const readNext = async () => {
    const { done, value } = await batches.next();
    return { done, value: done ? null : await addLines(value) };
  };
  let batch = await readNext(); // before the answer begins, so an error is still a 500
  res.type("json");
  res.write('{"balls":[');
  for (let isFirst = true; !batch.done; isFirst = false) {
    const text = batch.value.map((ball) => JSON.stringify(ball)).join(",");
    if (!res.write(isFirst ? text : `,${text}`)) {
      // Waits for a slow reader. One that leaves is not waited for.
      const left = new AbortController();
      const leave = () => left.abort();
      res.once("close", leave);
      if (!res.destroyed) await once(res, "drain", { signal: left.signal }).catch(() => {});
      res.off("close", leave);
    }
    if (res.destroyed) return;
    batch = await readNext(); // an error now cuts the answer off, see errorHandler
  }
  res.end("]}");
};

// The simulator plays by itself. This makes sure that it does, for example after it had
// stopped because of a problem. Only the demo can be simulated.
const simulate = async (req, res) => {
  const { id } = req.params;
  const demoId = await findDemoId();
  if (id !== DEMO && id.toLowerCase() !== String(demoId)) {
    if (!(await Match.exists({ _id: id }))) throw new AppError(404, "Match not found");
    throw new AppError(409, "Only the demo match can be simulated");
  }
  const { simulator } = req.app.locals;
  if (!simulator) throw new AppError(409, "The simulator is turned off on this server");
  simulator.ensure();
  res.json({ status: "running", matchId: demoId && String(demoId) });
};

module.exports = { demoToId, getBalls, simulate };
