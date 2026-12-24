// Plays the demo match ball after ball. server.js loads this file only if
// SIMULATOR_ENABLED is "true".
//
// Several servers may run a simulator at once. playTurn makes sure in the database that
// no ball is played twice. The timers here only decide when to ask, so they are not a
// lock: after a slow commit, two servers can play two different balls close together.
const { inspect } = require("../scripts/prepareSimulator");
const describeError = require("../utils/describeError");
const { playTurn, SimulatorError, TURN_EVERY } = require("./playTurn");

const MARGIN = 25; // milliseconds. Asking slightly too early would cost a whole extra wait.
const MIN_WAIT = 1000; // after a commit, and if no ball was due
const MAX_WAIT = TURN_EVERY + MARGIN; // matters only if the computer's clock is moved back
const MAX_RETRY_WAIT = 30000;

const retryWait = (failures) => Math.min(1000 * 2 ** (failures - 1), MAX_RETRY_WAIT);

// Never shows the error's message, which could name the database. A SimulatorError has
// only our own text.
const explain = (error) => {
  try {
    return error instanceof SimulatorError ? error.message : describeError(error);
  } catch {
    return "Unexpected error: no details available";
  }
};

// Tests pass their own "play", "check", "clock" and log functions.
const createSimulator = ({
  play = playTurn,
  check = inspect,
  clock = () => Date.now(),
  log = (line) => console.log(line),
  logError = (line) => console.error(line),
} = {}) => {
  let running; // the promise of start()
  let isStopping = false;
  let endPause = () => {};
  let endCheck;
  const checkEnded = new Promise((resolve) => {
    endCheck = resolve;
  });

  // A problem with the log must not stop the match.
  const write = (writeLine, text) => {
    try {
      writeLine(`Simulator: ${text}`);
    } catch {
      // Logging is unavailable.
    }
  };

  const pause = (wait) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, wait);
      endPause = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  // Only reads. What is missing or wrong must be put right by a person.
  const isPrepared = async () => {
    try {
      const { isReady, conflicts, missing } = await check();
      if (isStopping) return false; // nobody waits for the answer any more
      if (isReady) return true;
      const problems = [...conflicts, ...missing.map((item) => `missing: ${item}`)];
      write(logError, `not started, because the database is not ready. ${problems.join("; ")}`);
      write(logError, "for a full report, run: npm run prepare-simulator");
    } catch (error) {
      if (isStopping) return false; // probably only because the connection was closed
      write(logError, `not started, because the check failed. ${explain(error)}`);
    }
    return false;
  };

  const run = async () => {
    if (isStopping) return;
    // stop() may end this wait, because the check only reads. A turn is never left alone.
    const isReady = await Promise.race([isPrepared(), checkEnded]);
    if (!isReady || isStopping) return;
    write(log, "started");

    let failures = 0; // in a row
    while (!isStopping) {
      let wait = MIN_WAIT;
      try {
        const turn = await play();
        failures = 0;
        if (turn) {
          // This time is after the commit, so the next ball is at least MIN_WAIT later.
          const untilDue = turn.nextBallAt.getTime() - clock() + MARGIN;
          wait = Math.min(Math.max(untilDue, MIN_WAIT), MAX_WAIT);
          if (turn.isNewMatch) write(log, `match ${turn.match} started`);
          if (turn.isMatchOver) write(log, `match ${turn.match} finished`);
        }
      } catch (error) {
        if (error instanceof SimulatorError) {
          write(logError, `stopped until the server is started again. ${explain(error)}`);
          return;
        }
        failures++;
        wait = retryWait(failures);
        const next = isStopping ? "" : ` Trying again in ${wait / 1000} s.`;
        write(logError, `a turn failed.${next} ${explain(error)}`);
      }
      if (!isStopping) await pause(wait);
    }
    write(log, "stopped");
  };

  return {
    // Checks the database, and then plays until stop() is called or a person is needed.
    // The promise ends when the simulator does, and never rejects.
    start: () => (running ??= run()),
    // Starts no more turns. The promise ends when a turn that is being played has ended.
    // Such a turn cannot be cancelled. A check of the database is not waited for.
    stop: async () => {
      isStopping = true;
      endPause();
      endCheck();
      await running;
    },
  };
};

module.exports = { createSimulator };
