// What the server needs on a host: limits for logging in, CORS, and sending the built page.
require("./setup");
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const cors = require("cors");
const express = require("express");
const corsOptions = require("../config/cors");
const { createAuthLimits } = require("../middleware/authLimits");
const errorHandler = require("../middleware/errorHandler");
const notFound = require("../middleware/notFound");
const servePage = require("../middleware/servePage");

const serve = async (t, prepare) => {
  const app = express();
  app.use(express.json());
  prepare(app);
  app.use(notFound);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return (address, options) => fetch(base + address, options);
};

const startAuth = (t, limits) =>
  serve(t, (app) => {
    const { limitLogin, limitSignup } = createAuthLimits(limits);
    app.post("/login", limitLogin, (req, res) => {
      res.sendStatus(req.body.password === "right" ? 200 : 401);
    });
    app.post("/signup", limitSignup, (req, res) => res.sendStatus(201));
  });
const post = (ask, address, body, headers) =>
  ask(address, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const guess = async (ask, email, password = "wrong", headers) =>
  (await post(ask, "/login", { email, password }, headers)).status;

test("guessing one password is stopped, and other accounts still log in", async (t) => {
  const ask = await startAuth(t);
  const all = await Promise.all(Array.from({ length: 15 }, () => guess(ask, "asha@example.com")));
  assert.equal(all.filter((status) => status === 401).length, 10); // also if all come at once
  assert.equal(all.filter((status) => status === 429).length, 5);
  assert.equal(await guess(ask, " ASHA@example.com ", "right"), 429); // the same account
  assert.equal(await guess(ask, "ravi@example.com", "right"), 200);
  const answer = await post(ask, "/login", { email: "asha@example.com", password: "x" });
  assert.ok(Number(answer.headers.get("Retry-After")) > 800);
  assert.match((await answer.json()).message, /^Too many attempts\. Try again in 15 min\.$/);
});

test("a login that works sets the count back", async (t) => {
  const ask = await startAuth(t, { guesses: 3 });
  for (let round = 0; round < 3; round++) {
    assert.deepEqual([await guess(ask, "a@b.co"), await guess(ask, "a@b.co")], [401, 401]);
    assert.equal(await guess(ask, "a@b.co", "right"), 200);
  }
});

test("a tester can create 100 accounts and log in to all of them", async (t) => {
  const ask = await startAuth(t);
  for (let i = 0; i < 100; i++) {
    assert.equal((await post(ask, "/signup", {})).status, 201);
    assert.equal(await guess(ask, `fan${i}@example.com`, "right"), 200);
  }
  assert.equal((await post(ask, "/signup", {})).status, 429);
});

test("behind the host's proxy each visitor is counted alone, and nobody can pretend", async (t) => {
  process.env.CLIENT_IP_HEADER = "cf-connecting-ip";
  t.after(() => {
    process.env.CLIENT_IP_HEADER = "";
  });
  const ask = await startAuth(t, { guesses: 1 });
  const from = (address, more) => ({ "CF-Connecting-IP": address, ...more });
  assert.equal(await guess(ask, "a@b.co", "x", from("203.0.113.1")), 401);
  assert.equal(await guess(ask, "a@b.co", "x", from("203.0.113.1")), 429);
  assert.equal(await guess(ask, "a@b.co", "x", from("2001:db8::1")), 401);
  // The usual header can be sent by anybody, so it changes nothing.
  const lie = from("203.0.113.1", { "X-Forwarded-For": "198.51.100.7" });
  assert.equal(await guess(ask, "a@b.co", "x", lie), 429);
  // Without a usable header, the address of the connection counts.
  assert.equal(await guess(ask, "a@b.co", "x", from("nonsense")), 401);
  assert.equal(await guess(ask, "a@b.co"), 429);
});

test("only the listed pages may use the API from a browser", async (t) => {
  const ask = await serve(t, (app) => {
    app.use(cors(corsOptions("localhost, https://my-app.vercel.app/")));
    app.get("/x", (req, res) => res.json({}));
  });
  const allowed = async (origin, method = "GET") => {
    const headers = { ...(origin && { Origin: origin }), "Access-Control-Request-Method": "POST" };
    const answer = await ask("/x", { method, headers });
    assert.ok(answer.ok);
    return answer.headers.get("Access-Control-Allow-Origin");
  };
  for (const origin of ["https://my-app.vercel.app", "http://localhost:5173", "http://127.0.0.1:4173"]) {
    assert.equal(await allowed(origin), origin);
    assert.equal(await allowed(origin, "OPTIONS"), origin);
  }
  for (const origin of [
    ...["https://other.vercel.app", "https://my-app.vercel.app.evil.com", "http://localhost.evil.com"],
    ...["http://my-app.vercel.app", "null"],
  ]) {
    assert.equal(await allowed(origin), null);
  }
  assert.equal(await allowed(), null); // no Origin header: it is answered as usual
});

test("a wrong CORS_ORIGINS is refused, and an empty one means localhost", () => {
  assert.equal(corsOptions("").origin.length, 1);
  for (const wrong of ["*", "my-app.vercel.app", "https://my-app.vercel.app/login"]) {
    assert.throws(() => corsOptions(wrong), /^Error: CORS_ORIGINS must be a list/);
  }
});

test("the page is sent for its own addresses, and the API keeps its 404", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "krikbuzz-page-"));
  t.after(() => fs.rmSync(folder, { recursive: true }));
  assert.throws(() => servePage(folder), /client\/dist is missing/);
  fs.mkdirSync(path.join(folder, "assets"));
  fs.writeFileSync(path.join(folder, "index.html"), "<p>the page</p>");
  fs.writeFileSync(path.join(folder, "assets/app-1.js"), "app()");
  const ask = await serve(t, (app) => app.use(servePage(folder)));

  for (const address of ["/", "/login", "/match/demo?x=1"]) {
    const answer = await ask(address);
    assert.deepEqual([answer.status, await answer.text()], [200, "<p>the page</p>"]);
    assert.equal(answer.headers.get("Cache-Control"), "no-cache");
  }
  const script = await ask("/assets/app-1.js");
  assert.match(script.headers.get("Cache-Control"), /max-age=31536000, immutable/);
  for (const address of ["/api/nothing", "/api", "/ws", "/assets/old.js", "/robots.txt"]) {
    const answer = await ask(address);
    assert.equal(answer.status, 404, address);
    assert.match(answer.headers.get("Content-Type"), /json/);
  }
  assert.equal((await ask("/login", { method: "POST" })).status, 404);
});
