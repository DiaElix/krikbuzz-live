// Lets several requests do heavy work one after the other instead of all at once.
//
// take(work) waits for its turn, runs "work" and gives its result. After each turn there is a pause,
// so that everything else the server does gets its share. It is longer, "busyPause", if others are
// waiting. The turns are given in the order in which they were asked for. A request with many parts
// asks again for each part, so nobody has to wait until another request is completely done.
const createTurns = ({ pause, busyPause }) => {
  let last = Promise.resolve(); // ends when the next one may begin
  let waiting = 0;

  const rest = () =>
    new Promise((resolve) => setTimeout(resolve, waiting > 0 ? busyPause : pause));

  // If "isWanted" says no when the turn comes, nothing is done and the result is null.
  const take = (work, isWanted = () => true) => {
    let hasWorked = false;
    waiting++;
    const result = last.then(() => {
      waiting--;
      if (!isWanted()) return null;
      hasWorked = true;
      return work();
    });
    // Whoever asked gets the error. The others go on.
    last = result.catch(() => {}).then(() => (hasWorked ? rest() : undefined));
    return result;
  };
  return { take };
};

module.exports = { createTurns };
