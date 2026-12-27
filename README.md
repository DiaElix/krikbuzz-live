# Krikbuzz Live

A live cricket match centre. A simulator plays an invented T20 match without end, with a new ball about every 2.2 seconds. Fans see each ball live, chat, predict the next over and ask questions about the match.

**Live link:** https://krikbuzz-live-6ve6.onrender.com

It runs on a free server. If nobody has used it for 15 minutes, the first visit can take about a minute.

[Test logins](#test-logins) · [Feature status](#feature-status) · [Setup](#run-it-on-your-computer) · [Architecture](ARCHITECTURE.md) · [AI usage log](#ai-usage-log)

## What it does

- **Live score:** scoreboard, ball feed and commentary. After a lost connection, the page loads what it missed.
- **Predictions:** guess the runs of the next over: 0–5, 6–10 or 11+. The right group gives 10 points, the one next to it gives 3. An over is locked when its first ball is bowled.
- **Leaderboard:** updated after each over that somebody predicted.
- **Fan chat:** abusive messages are refused, and each fan can send 5 messages in 10 seconds.
- **AI:** livelier commentary, "Ask the Match", and a summary with 3 highlights after each innings.
- **Voice (bonus):** tap the microphone in "Ask the Match", speak the question, and have the answer read aloud.
- **Accounts:** watching and asking need no account. Chatting and predicting do.

## Test logins

| Role | Email | Password |
|---|---|---|
| Fan | `fan.test@example.com` | `KrikFan-Demo-2026` |
| Admin | given privately with the submission | |

The fan login is a shared test account with made-up details. You can also sign up with your own.

The admin login is not in this public file, because an admin can change and delete matches and teams. To see that the server checks the role, send `POST /api/matches/demo/simulate` with the fan's token. The answer is 403.

## Feature status

| | Feature | Status | Notes |
|---|---|---|---|
| M1 | Sign-up, login, roles | Done | The server reads the role from the database on every protected request |
| M2 | Live feed and scoreboard | Done | Every ball is stored with a number. Only legal balls count towards the over. |
| M3 | Realtime and reconnect | Done | Live test below |
| M4 | Predictions and leaderboard | Done | One prediction for each fan and over, locked when the over starts |
| M5 | Fan chat | Done | 5 messages in 10 seconds, and abuse gets a 422 |
| M6 | AI commentary | Done, with a daily limit | Every ball has a line. Gemini writes it only while somebody watches and until the free daily limit is used up. Otherwise the line comes from code. |
| M6 | Ask the match | Done | Answers come from stored balls. Anything else is refused. |
| M7 | Mobile page, loading, empty and error states, accessibility basics | Done | Not tested with a real screen reader |
| G1 | Two servers with Redis | Not built | Two servers can share a match through MongoDB. This was tested only locally. Live chat reaches only fans on the same server. |
| G2 | Innings summary with 3 highlights | Done | Gemini words it within a daily limit. Otherwise it comes from code. |
| Bonus | Voice "Ask the match" | Done | Needs Chrome, Edge or Safari |
| Bonus | Push notifications for wickets | Not built | |
| Bonus | Offline scorecard (PWA) | Not built | |

**Live test on 27 December 2026:** 50 viewers watched the live link for 80 seconds. All 50 connected, and no ball was lost or out of order. From the creation of a ball until all 50 had it took 0.80 seconds in the middle case and 0.97 seconds at most. The longest gap between two balls was 2.42 seconds. 10 viewers left for 12 seconds, came back and got every ball they had missed.

## Tech stack

| Part | Used |
|---|---|
| Web page | React 18, Vite 5, Tailwind CSS, React Router, Axios |
| Server | Node.js, Express 5, `ws` for WebSocket |
| Database | MongoDB Atlas with Mongoose 9 |
| Login | JSON Web Tokens, passwords hashed with bcrypt |
| AI | Google Gemini, free tier |
| Hosting | Render, free plan. One server sends the page, the API and the live updates. |

## Run it on your computer

You need Node.js (version 26 was used) and a MongoDB database. It must be Atlas or another replica set, because the server uses transactions.

Get the code:

```
git clone https://github.com/DiaElix/krikbuzz-live.git
cd krikbuzz-live
```

**1. Server.** In the first terminal:

```
cd server
npm ci
copy .env.example .env
```

On macOS or Linux, use `cp` instead of `copy`. Fill in `server/.env`, then:

```
npm run prepare-simulator -- --apply
npm start
```

`prepare-simulator` is needed once for each database. It lists what is missing, asks, and then adds the two demo teams, their players, the indexes and the simulator's record. It never changes or deletes existing data.

**2. Page.** In a second terminal:

```
cd client
npm ci
copy .env.example .env
npm run dev
```

Open the address that Vite shows, normally http://localhost:5173.

**3. Admin (optional).** Sign up on the page first. Then, in `server`, run `npm run make-admin -- <the account's email>`.

### Environment variables

Never commit a `.env` file.

| Where | Name | Meaning |
|---|---|---|
| server | `MONGODB_URI` | Needed. The database address. |
| server | `JWT_SECRET` | Needed. At least 32 characters. |
| server | `MONGODB_DB_NAME` | Name of the database |
| server | `SIMULATOR_ENABLED` | `true` plays the demo match and turns on live updates |
| server | `GEMINI_API_KEY` | Without it, the app works with its own texts |
| server | `PORT` | 5000 if empty |
| server | `CORS_ORIGINS` | Other web addresses that may use the API |
| server | `SERVE_CLIENT` | `true` also sends the built page |
| server | `CLIENT_IP_HEADER`, `TRUST_PROXY` | How to find a visitor's address behind a proxy |
| server | `AI_COMMENTARY_PER_DAY`, `AI_ASK_PER_DAY`, `AI_SUMMARIES_PER_DAY`, `GEMINI_MODELS` | Optional AI settings |
| client | `VITE_API_URL`, `VITE_WS_URL` | Address of the server, read when the page is built |

## Run the tests

```
cd server
npm test
```

```
cd client
node --test "tests/*.test.js"
npm run lint
```

These tests never use the real database or Gemini. The server's database tests are skipped unless `TEST_MONGODB_URI` is set. It must be a new, temporary MongoDB on your own computer, and most of these tests need a replica set. The start of [simulator.db.test.js](server/tests/simulator.db.test.js) says how to start one. While the variable is set, run one file at a time, for example `node --test --test-force-exit tests/chat.db.test.js`.

To watch a running server as 50 viewers for 45 seconds, run this in `server`:

```
node scripts/checkLive.js http://localhost:5000 50 45
```

## Architecture

[ARCHITECTURE.md](ARCHITECTURE.md) has the diagram, the data model and the trade-offs. In short:

- **Saved first, sent second.** The simulator saves a ball, its commentary and the score in one transaction. Only then do the live updates read it from the database and send it. A ball that was not saved can never be shown.
- **The database is the only source of truth.** After a restart, the match goes on from the last saved ball.
- **The AI never delays a ball.** Each ball is sent with a text made in code. The AI line replaces it later.
- **Long histories take turns.** A request for more than 500 balls is read in parts with pauses, so it does not hold up the live balls.

| Folder | Content |
|---|---|
| [server/simulator](server/simulator) | Plays the match |
| [server/realtime](server/realtime) | WebSocket updates |
| [server/services](server/services) | Balls, chat, predictions and AI |
| [server/routes](server/routes), [server/controllers](server/controllers) | REST API |
| [server/models](server/models) | Database models |
| [client/src](client/src) | The web page |

## API routes

`:id` is a match ID or `demo`. Login means the header `Authorization: Bearer <token>`.

| Method | Route | Who | What |
|---|---|---|---|
| GET | `/api/health` | all | Says that the server answers |
| POST | `/api/auth/signup` | all | New account (`/api/auth/register` also works) |
| POST | `/api/auth/login` | all | Gives a token |
| GET | `/api/auth/me` | login | Own account |
| GET | `/api/matches`, `/api/matches/:id` | all | Matches |
| GET | `/api/matches/:id/score` | all | Score |
| GET | `/api/matches/:id/deliveries` | all | Balls of one match, in pages |
| GET | `/api/matches/:id/commentary` | all | Commentary made in code, in pages |
| GET | `/api/matches/:id/balls?since=` | all | Every ball after a number |
| GET | `/api/matches/:id/leaderboard` | all | Points |
| POST | `/api/matches/:id/predictions` | login | Predict the next over |
| GET | `/api/matches/:id/predictions` | login | Own predictions |
| GET | `/api/matches/:id/chat?since=` | all | Chat messages |
| POST | `/api/matches/:id/chat` | login | Send a message |
| POST | `/api/matches/:id/ask` | all | Ask about the match |
| GET | `/api/matches/:id/lines` | all | AI commentary |
| GET | `/api/matches/:id/summaries` | all | Innings summaries |
| POST | `/api/matches/:id/simulate` | admin | Makes sure that the demo is running |
| POST, PATCH, DELETE | `/api/matches`, `/api/matches/:id` | admin | Manage matches |
| GET | `/api/teams`, `/api/teams/:id` | all | Teams |
| POST, PATCH, DELETE | `/api/teams`, `/api/teams/:id` | admin | Manage teams |

WebSocket:

| Address | What |
|---|---|
| `/ws?matchId=demo&since=<number>` | Every ball after that number, then each new ball |
| `/ws` | Used by the page. It sends a `subscribe` message and gets balls together with the score. See [socket.js](server/realtime/socket.js). |

Common errors: 400 wrong input, 401 not logged in, 403 not an admin, 404 not found, 409 conflict (for example a second prediction for the same over), 422 abusive message, 429 too many requests.

## How a reconnecting fan gets missed balls

Every ball has a number, and the numbers have no gaps.

**The ball stream** (`/ws?matchId=demo&since=`):

1. The fan connects again with the number of the last ball they have.
2. The server first sends every saved ball after it, in order.
3. The fan joins the live balls only when nothing new came in while the server was reading. Otherwise it reads again.
4. A ball whose number the fan already has is not sent again.

So no ball is lost or repeated, also when a new match has started. See [ballStream.js](server/realtime/ballStream.js).

**The web page** works in a similar way:

1. After a lost connection it tries again, first after about 2 seconds and later after at most about 18.
2. It tells the server its match and its last ball. The server answers with the range that is missing.
3. The page loads that range from the REST API and keeps new live balls until that is done.
4. If a new match has started, the page shows the new match from its first ball. The old one stays in the API.

## How the AI is kept from inventing stats

**Code does the counting, and Gemini only chooses and words.** All numbers are worked out from the saved balls in [facts.js](server/services/facts.js).

- **Ask the Match:** Gemini gets a list of finished facts and the question. It must say which facts it used.
- **Summaries:** Gemini gets only facts about that innings.
- **Commentary:** Gemini gets only the names and the result of each ball.

Then code checks the text before anyone sees it, in [checkText.js](server/services/checkText.js):

- Every sentence of an answer or summary must match one of the facts, with the same names, and the same numbers in the same order.
- Guesses such as "will", "likely" or "career" are refused.
- A commentary line may use only allowed words, the right names and the right result. It cannot add a shot, a fielder or the crowd.

If the check fails, or if Gemini is slow or out of quota, fans get the text made in code. Questions about the weather, who will win or other matches get a polite refusal. The check is strict, but no check of free text can be proven perfect.

**Voice:** the browser turns speech into text, and that text goes to the same `ask` route as a typed question. So the same facts and checks apply. No sound goes to our server, but some browsers, such as Chrome, send it to their own speech service. See [voice.js](client/src/services/voice.js).

**Chat:** a word list checks each message first. Then its text goes to Google's Gemini for a second check, without the fan's name. If Gemini does not answer within 3 seconds, only the word list counts.

## What breaks first at 100,000 fans

This is worked out from the code and small tests. It was not tested with 100,000 fans.

1. **Live connections, first of all.** One server accepts 200 connections from pages and 2,000 to the ball stream. So fan number 201 on the page gets no live updates. With today's limit, 100,000 fans would need 500 servers.
2. **Sending.** One update is about 1.6 KB. For 100,000 fans every 2.2 seconds, that is about 45,000 messages and 73 MB each second. The free server has a tenth of a processor.
3. **Loading the page.** Opening it takes more than ten requests, and all fans load again when a new match starts. Most answers are read from the database each time, because there is no cache.
4. **The database.** Every server with viewers reads each new ball itself, with about 9 reads. That is fine for a few servers. With 500 it is about 2,000 reads each second.
5. **Several servers.** Rate limits are counted in each server's memory, and a chat message is sent live only to fans on the same server.
6. **The AI quota.** It is used up long before that. Then the texts made in code stay.

**What would come next:** a paid host with several servers, Redis to pass each ball and chat message on once and to share the rate limits, a CDN for the page, a short cache for the score, and a higher connection limit after load tests.

## Known limits

- **Free Gemini quota.** The app allows itself 350 commentary requests a day. That is at most 2,800 balls, or about 1 hour 40 minutes of play while somebody is watching. It also allows 200 AI answers a day (6 a minute for all fans together) and 60 summaries.
- **No Redis.** The app is made to run on one server. See above.
- **Free hosting.** The server has little power and sleeps after 15 minutes without visitors. The match stops while it sleeps. An uptime monitor checks it every 5 minutes to keep it awake.
- **Sometimes more than 3 seconds between balls.** The aim is less than 3. In one live check, one gap was 3.5 seconds. The server had saved the balls on time, so that one arrived late. The cause is not known. In the next 2 minutes, the longest gap was 2.8 seconds.
- **Full histories right after a restart.** In a local test with 42,000 balls and as little power as the free server, five full histories at once right after a restart caused one gap of 2.9 to 4.2 seconds.
- **Refused WebSocket connections close late.** For a wrong address, the error message comes at once. On Render the connection then stays open for about 20 seconds and ends with code 1006 instead of 1008. The server cuts it off after 1 second, but this does not seem to get through Render's proxy. The page does not wait for it.
- **Voice depends on the browser.** It is made for Chrome, Edge and Safari. Firefox cannot do it, so there the page says so and typing still works. The invented player names can be misheard.
- **Emails are not checked.** Anybody can sign up with an address that is not theirs.
- **Only the demo match is live.** Other matches can be saved and shown, but nothing plays them.

## AI usage log

AI was used in two ways: to build the project, and inside the app.

### Building it: Claude Code

Claude Code, an AI coding tool, was used for code, tests and documents. The Git history shows where: 15 of the first 38 commits name Claude as co-author. The other 23 do not have that line, but this does not mean that they were made without AI.

| Date (2026) | Work | Commits that name Claude |
|---|---|---|
| 23 December | Express server, database models, first tests | 3 of 3 |
| 24 December | Login, teams and matches, scoring engine, simulator, score API, WebSocket hub | 4 of 24 |
| 25 December | Simulator checks, web page | 0 of 3 |
| 26 December | Required API and ball stream, predictions, chat, AI features, deployment, README | 7 of 7 |
| 27 December | Voice "Ask the match" ([pull request 1](https://github.com/DiaElix/krikbuzz-live/pull/1)) | 1 of 1 |

ARCHITECTURE.md and the test logins, feature status and AI usage log in this README were also written with Claude Code.

The work was checked with the automated tests in [server/tests](server/tests) and [client/tests](client/tests), and with the live test above.

### Inside the app: Google Gemini

| Use | What Gemini gets | What keeps it safe |
|---|---|---|
| Commentary | The names and result of 8 balls | Code checks each line. The simple line stays if the check fails. |
| Ask the match | Finished facts and the question | Code checks the answer against the facts |
| Innings summary | Facts about that innings | The same check |
| Chat check | The text of a message, without the fan's name | A word list runs first, and works alone if Gemini does not answer |

The models are `gemini-3.5-flash-lite` and `gemini-3.1-flash-lite`. The instructions given to them are in the code: [commentator.js](server/services/commentator.js), [ask.js](server/services/ask.js), [summaries.js](server/services/summaries.js) and [moderation.js](server/services/moderation.js).
