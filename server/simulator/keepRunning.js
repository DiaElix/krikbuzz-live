// Keeps the demo going for ever. A simulator ends by itself if the database cannot be
// checked or if a saved score is wrong. This starts a new one a little later. That is safe:
// every simulator checks all scores again before each ball, and never plays on wrong ones.
const RETRY_AFTER = 30000;

const keepRunning = (create, { retryAfter = RETRY_AFTER } = {}) => {
  let simulator = null;
  let running = null; // the promise of the loop
  let isStopping = false;
  let endPause = () => {};

  const run = async () => {
    while (!isStopping) {
      simulator = create();
      await simulator.start();
      if (isStopping) return;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, retryAfter);
        timer.unref?.();
        endPause = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  };

  return {
    start: () => (running ??= run()),
    // Tries again now, if it is only waiting for that.
    ensure: () => endPause(),
    // Returns whether the last ball that was tried is certainly saved.
    stop: async () => {
      isStopping = true;
      endPause();
      return simulator ? simulator.stop() : false;
    },
  };
};

module.exports = { keepRunning };
