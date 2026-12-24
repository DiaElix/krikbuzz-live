// Finds the balls of the demo match that were newly saved, and reads each of them once for
// all viewers of this server.
//
// MongoDB is the only source. Nothing is passed on from the simulator's memory, so a ball
// that was not saved, or was undone, can never be sent. wake() only means "look now".
//
// SEVERAL SERVERS: each one follows the database by itself, for its own viewers. They never
// talk to each other, and need no Redis, change stream or outbox. The cost is that each
// server that has viewers reads every ball itself: 9 reads and a commit for one ball, or
// roughly 8 KB (estimated, both directions), however many viewers it has. All day, that is
// about 2 GB in a week for each such server. A server without viewers reads nothing.
//
// MISSED MATCHES: the simulation record names only the match of now. If the database cannot
// be reached for longer than a whole match, that match is never sent here, and nobody is
// told about it: the updates go on with the match of now, from its first ball. Nothing is
// lost. All matches stay in the REST API, and GET /api/matches?isDemo=true lists them.
const mongoose = require("mongoose");
const Simulation = require("../models/Simulation");
const describeError = require("../utils/describeError");
const { inTransaction } = require("../utils/transaction");
const {
  loadCount,
  loadScore,
  loadDeliveries,
  loadCommentary,
  damage,
} = require("../controllers/scoreController");

const MAX_BALLS = 20; // in one update. If more are missing, several updates follow.

// Milliseconds. If wake() is not called, for example because another server plays the
// match, the next look is LATE after the next ball is due.
const LATE = 1500;
const MIN_WAIT = 1000;
const MAX_WAIT = 5000;
const QUIET_CHECKS = 30; // after so many looks without a new ball, look less often
const QUIET_WAIT = 10000;
const MAX_RETRY_WAIT = 30000;

// A missing match is damage here, because the simulation record says that it exists.
const isDamage = (error) => error?.isDamage === true || error?.status === 404;

// "majority" gives only what stays saved if a database server fails.
const readSimulation = async () => {
  const simulation = await Simulation.findOne({ _id: "demo" })
    .select(["match", "turn", "nextBallAt"])
    .readConcern("majority")
    .lean();
  const { match, turn, nextBallAt } = simulation ?? {};
  const isRight =
    (match === null || match instanceof mongoose.Types.ObjectId) &&
    Number.isInteger(turn) &&
    nextBallAt instanceof Date &&
    !Number.isNaN(nextBallAt.getTime());
  if (!isRight) throw damage("The simulation record is missing or damaged");
  return { matchId: match && String(match), turn, nextBallAt: nextBallAt.getTime() };
};

// Runs "work" so that all its reads show the database at one moment. It may run again
// after a temporary error, so only the last result counts.
const atOneMoment = async (work) => {
  let result;
  await inTransaction(async (session) => {
    result = undefined;
    result = await work(session);
  });
  return result;
};

// Reads the balls after "last", or returns null if there are none. Throws if anything is
// missing or damaged, and then nothing of it is used.
const readBatch = ({ matchId, last }) =>
  atOneMoment(async (session) => {
    const match = await loadCount(matchId, session);
    if (match.last < last) throw damage("The match has fewer balls than before");
    if (match.last === last) return null;
    const range = { from: last + 1, to: Math.min(last + MAX_BALLS, match.last) };
    const deliveries = await loadDeliveries(match, range, session);
    // The text about the toss has the number 0, and comes with the first ball.
    const texts = { from: last === 0 ? 0 : range.from, to: range.to };
    const commentary = await loadCommentary(match, texts, session);
    const score = await loadScore(matchId, session);
    return {
      type: "update",
      matchId,
      ...range,
      deliveries,
      commentary,
      commentarySequence: range.to,
      // The score is of the newest ball. That can be after "to", if more updates follow.
      score,
      scoreSequence: score.lastSequence,
    };
  });

// "onEvent" gets each update, in order. It must deal with viewers who cannot be reached.
const createFollower = ({ onEvent, logError = (line) => console.error(line) }) => {
  let run = null; // everything that belongs to one start()
  const running = new Set(); // the promises of all runs that have not ended

  const log = (text) => {
    try {
      logError(`Live updates: ${text}`);
    } catch {
      // Logging is unavailable.
    }
  };
  // Never shows the error's message, which could name the database.
  const explain = (error) => {
    if (isDamage(error)) return "the saved match is damaged or incomplete";
    try {
      return describeError(error);
    } catch {
      return "Unexpected error: no details available";
    }
  };

  // The cursor says what was read, and not what each viewer got. So an error in here must
  // neither move it back nor stop the updates.
  const pass = (event) => {
    try {
      onEvent(event);
    } catch (error) {
      log(`something could not be passed on. ${explain(error)}`);
    }
  };
  const resyncAt = ({ cursor }) => ({
    type: "resync",
    matchId: cursor.matchId,
    lastSequence: cursor.last,
  });
  // Once for each problem. Whoever joins later learns of it from problem().
  const askForResync = (own) => {
    if (own.isBlocked) return;
    own.isBlocked = true;
    pass(resyncAt(own));
  };

  // Sends all new balls of the cursor's match. The cursor moves only here, only after a
  // batch was read completely, and in the same step in which the batch is sent.
  const sendNew = async (own) => {
    for (;;) {
      const batch = await readBatch(own.cursor);
      if (own.isOver || !batch) return;
      own.cursor = { matchId: batch.matchId, last: batch.to };
      own.isNews = true;
      own.isBlocked = false;
      pass(batch);
      if (batch.to === batch.scoreSequence) return;
    }
  };

  const catchUp = async (own, { matchId, turn }) => {
    if (matchId !== null && matchId !== own.cursor.matchId) {
      // The last balls of the old match come first. No more can follow them.
      if (own.cursor.matchId !== null) {
        try {
          await sendNew(own);
        } catch (error) {
          // A finished match that is damaged must not hold up the new one for ever. Viewers
          // are told which ball was the last good one.
          if (!isDamage(error)) throw error;
          if (own.isOver) return;
          log(`the end of match ${own.cursor.matchId} was not sent. ${explain(error)}`);
          askForResync(own);
        }
      }
      if (own.isOver) return;
      own.cursor = { matchId, last: 0 };
      own.isBlocked = false;
    }
    if (own.cursor.matchId !== null) await sendNew(own);
    // Only now. After a failure the turn still looks new, so the balls are read again.
    own.turn = turn;
  };

  // Where the match is now. Balls that were saved before are not sent: viewers load them
  // with the REST API.
  //
  // Waits for the runs before it. Otherwise, while the database hangs, viewers who leave and
  // come back would each add one more read that hangs.
  const findStart = async (own, earlier) => {
    await Promise.all(earlier);
    if (own.isOver) throw new Error("Stopped before it began");
    const { matchId, turn, nextBallAt } = await readSimulation();
    let last = 0;
    if (matchId !== null) {
      if (own.isOver) throw new Error("Stopped while it began");
      ({ last } = await atOneMoment((session) => loadCount(matchId, session)));
    }
    own.cursor = { matchId, last };
    own.turn = turn; // read before the count, so a ball in between is looked for again
    return nextBallAt;
  };

  const pause = (own, wait) =>
    new Promise((resolve) => {
      if (own.isOver || own.isWoken) return resolve();
      const timer = setTimeout(resolve, wait);
      own.endPause = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const waitFor = (nextBallAt, quiet) => {
    if (quiet >= QUIET_CHECKS) return QUIET_WAIT;
    return Math.min(Math.max(nextBallAt + LATE - Date.now(), MIN_WAIT), MAX_WAIT);
  };

  const follow = async (own, nextBallAt) => {
    let wait = waitFor(nextBallAt, 0);
    let quiet = 0;
    let failures = 0; // in a row
    while (!own.isOver) {
      await pause(own, wait);
      if (own.isOver) return;
      own.isWoken = false;
      own.isNews = false;
      const isLast = own.isFinishing; // before the first read, so that this look sees all
      try {
        const simulation = await readSimulation();
        if (own.isOver) return;
        const isSame = simulation.turn === own.turn && simulation.matchId === own.cursor.matchId;
        if (!isSame) await catchUp(own, simulation);
        quiet = own.isNews ? 0 : quiet + 1;
        failures = 0;
        own.isBlocked = false;
        wait = waitFor(simulation.nextBallAt, quiet);
      } catch (error) {
        if (own.isOver) return;
        failures++;
        if (failures === 1) log(`waiting, and trying again. ${explain(error)}`);
        if (isDamage(error)) askForResync(own);
        wait = Math.min(1000 * 2 ** (failures - 1), MAX_RETRY_WAIT);
      }
      if (isLast) return;
    }
  };

  return {
    // The promise ends when position() is known. If that fails, it rejects, and the next
    // call tries again.
    start: () => {
      if (run) return run.ready;
      const own = {
        cursor: null,
        turn: null, // the newest turn whose balls were all sent
        isBlocked: false, // whether damaged data stops the updates, and viewers were told
        isOver: false,
        isFinishing: false,
        isWoken: false,
        endPause() {},
      };
      run = own;
      const starting = findStart(own, [...running]);
      own.ready = starting.then(() => {});
      const ended = starting
        .then(
          (nextBallAt) => follow(own, nextBallAt),
          (error) => {
            if (!own.isOver) log(`not available. ${explain(error)}`);
            if (run === own) run = null;
          }
        )
        .finally(() => running.delete(ended));
      running.add(ended);
      return own.ready;
    },
    // Everything up to this ball was sent, or was saved before the start. Every later ball
    // will be sent.
    position: () => ({ matchId: run.cursor.matchId, lastSequence: run.cursor.last }),
    // The message for a viewer who joins while damaged data stops the updates, or null.
    problem: () => (run.isBlocked ? resyncAt(run) : null),
    // Looks at once, or once more if it is looking just now.
    wake: () => {
      if (!run) return;
      run.isWoken = true;
      run.endPause();
    },
    // Looks one last time, from now on, and sends what it finds. The promise ends after that,
    // also if it failed. If it takes too long, call stop().
    finish: async () => {
      if (run) {
        run.isFinishing = true;
        run.isWoken = true;
        run.endPause();
      }
      await Promise.all(running);
    },
    // Sends nothing more, and moves the cursor no more, even if a read is still running. The
    // promise ends when no database work is left.
    stop: async () => {
      if (run) {
        run.isOver = true;
        run.endPause();
        run = null;
      }
      await Promise.all(running);
    },
  };
};

module.exports = { createFollower, MAX_BALLS };
