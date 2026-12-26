// Allows each key, such as a user ID, "most" calls in any period of "within" milliseconds.
// It is kept in memory: several servers would each count for themselves.
const createRateLimit = ({ most, within, clock = Date.now }) => {
  const calls = new Map(); // key -> times of the calls that count, oldest first
  let sweptAt = clock();

  // Forgets everyone who has not called lately, so that the memory does not grow for ever.
  const sweep = (now) => {
    if (now - sweptAt < within) return;
    sweptAt = now;
    for (const [key, times] of calls) {
      if (times.at(-1) <= now - within) calls.delete(key);
    }
  };

  // Counts a call and returns 0, or returns how many milliseconds to wait. A refused call
  // does not count. Nothing is awaited here, so calls at the same moment are counted right.
  const waitFor = (key) => {
    const now = clock();
    sweep(now);
    const times = (calls.get(key) ?? []).filter((time) => time > now - within);
    if (times.length >= most) return times[0] + within - now;
    calls.set(key, [...times, now]);
    return 0;
  };
  waitFor.forget = (key) => calls.delete(key);
  return waitFor;
};

module.exports = { createRateLimit };
