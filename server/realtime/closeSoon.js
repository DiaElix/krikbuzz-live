// Closes a viewer's connection, and cuts it off if the viewer has not closed it in time.
//
// Normally the viewer gets the code, answers, and the connection ends at once. On Render's free
// plan that did not happen: viewers got the error message, but the connection stayed open for 20 s.
// Those viewers then see the code 1006 instead of ours. The error message says what was wrong.
const closeSoon = (socket, code, reason, within) => {
  const timer = setTimeout(() => socket.terminate(), within);
  socket.once("close", () => clearTimeout(timer));
  socket.close(code, reason);
};

module.exports = closeSoon;
