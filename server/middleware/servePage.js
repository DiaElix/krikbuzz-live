const fs = require("node:fs");
const path = require("node:path");
const express = require("express");

const DIST = path.join(__dirname, "../../client/dist"); // made by "npm run build" in client

// Sends the built React app, so that one address has the page, the API and /ws. Any address that
// React Router knows, such as /login, gets index.html. A wrong address under /api or for a file
// still ends in a 404.
const servePage = (folder = DIST) => {
  const page = path.join(folder, "index.html");
  if (!fs.existsSync(page)) {
    throw new Error("SERVE_CLIENT is true, but client/dist is missing. Build the client first");
  }
  const router = express.Router();
  // Their names change with their content, so browsers may keep them.
  router.use("/assets", express.static(path.join(folder, "assets"), { immutable: true, maxAge: "1y" }));
  router.use(express.static(folder, { index: false }));
  router.get("/{*path}", (req, res, next) => {
    if (/^\/(api|ws|assets)(\/|$)/i.test(req.path) || path.extname(req.path)) return next();
    // Always asked for again, or a browser could keep a page whose files are gone.
    res.set("Cache-Control", "no-cache");
    res.sendFile(page);
  });
  return router;
};

module.exports = servePage;
