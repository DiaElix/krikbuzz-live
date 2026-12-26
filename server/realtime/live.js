// Everything that is sent over WebSocket at /ws. There are two ways to use it:
//   /ws?matchId=...&since=...   sends one message for each ball, see ballStream.js
//   /ws                         sends updates with the score and texts after a "subscribe"
//                               message, see socket.js. The web page uses this one.
const { createLiveUpdates, isLiveRequest } = require("./socket");
const { createBallStream, isBallRequest } = require("./ballStream");

const createLive = () => {
  const updates = createLiveUpdates();
  const balls = createBallStream();
  const both = (step) => () => Promise.all([updates[step](), balls[step]()]).then(() => {});
  return {
    handleUpgrade: (req, socket, head) =>
      (isBallRequest(req) ? balls : updates).handleUpgrade(req, socket, head),
    wake: () => {
      updates.wake();
      balls.wake();
    },
    refuseNew: () => {
      updates.refuseNew();
      balls.refuseNew();
    },
    abandon: () => {
      updates.abandon();
      balls.abandon();
    },
    finish: both("finish"),
    close: both("close"),
  };
};

module.exports = { createLive, isLiveRequest };
