# Architecture

How Krikbuzz Live is built, what it stores, and why it was built this way. The [README](README.md) says how to run it and lists the API routes.

## Diagram

One Node.js server on Render does everything: it plays the match, answers requests, sends live updates and delivers the web page.

```mermaid
flowchart TB
  page["Fan's browser<br/>React page"]
  subgraph server["One Node.js server on Render"]
    api["REST API<br/>login, balls, predictions, chat, ask"]
    hub["WebSocket hub<br/>/ws"]
    sim["Ball simulator<br/>one ball every 2.2 s"]
    ai["AI services<br/>commentary, answers, summaries, chat check"]
  end
  db[("MongoDB Atlas")]
  gemini["Google Gemini"]

  page -->|"requests"| api
  hub -->|"live balls, chat, leaderboard"| page
  sim -->|"1. saves the ball"| db
  sim -->|"2. says: look now"| hub
  hub -->|"3. reads the saved ball"| db
  api <--> db
  api --> ai
  ai <-->|"facts in, text out"| gemini
  ai <--> db
```

## The life of one ball

1. The simulator picks a random ball. The scoring engine applies the T20 rules to it.
2. The ball, the new score and a simple commentary line are saved in one **transaction**: all of it is saved, or nothing is.
3. The simulator tells the hub to look. The hub reads the ball from the database and sends it to every fan.
4. If the ball ended an over, the predictions for that over are scored and the new leaderboard is sent.
5. While fans are watching, Gemini writes livelier lines for 8 balls at a time. Code checks each line, and a good one replaces the simple line.

Steps 4 and 5 run beside the match, so they never hold up the next ball.

**The main rule: save first, send second.** The hub sends only what is in the database, so a fan can never see a ball that was not saved.

## Data model

Each row is one MongoDB collection.

| Collection | One record is | Important fields | Rule kept by the database |
|---|---|---|---|
| `users` | an account | name, email, password hash, role | an email is used once |
| `teams` | a team | name, short name, its players | a short name is used once |
| `players` | a player | name, role, team | a name is used once in a team |
| `matches` | a match | two teams, status, toss, result, `deliveryCount`, `seqOffset` | |
| `innings` | one innings of a match | runs, wickets, legal balls, extras, who is playing now | an innings number is used once in a match |
| `deliveries` | one ball | match, innings, `sequence`, batter, bowler, runs, extras, wicket | a `sequence` is used once in a match |
| `commentaries` | a simple text made by code | match, `sequence`, text | |
| `linebatches` | the commentary for 8 balls in a row | the lines, and if each came from the AI or from code | one record for each group of 8 |
| `inningssummaries` | the summary of one innings | text, 3 highlights | one for each innings |
| `predictions` | one fan's guess for one over | user, match, innings, over, bucket, status, points | one for each fan and over |
| `chatmessages` | an accepted chat message | room, `seq`, user, text | a `seq` is used once in a room |
| `simulations` | the simulator's state | current match, time of the next ball | there is only one |
| `aiusages` | how often Gemini was used in a day | use, day, number of calls | one for each use and day |

**Two numbers for a ball.** `sequence` counts the balls of one match: 1, 2, 3 and so on. The demo plays match after match, so fans need a number that never starts again. That is `seq`:

```
seq = seqOffset (all demo balls before this match) + sequence
```

A fan who reconnects sends their last `seq` and gets every ball after it. Over and ball numbers would not work here, because the ball after a wide has the same number again.

**The leaderboard is not stored.** It is added up from the scored predictions each time, so there is no second total that could be wrong.

The models are in [server/models](server/models).

## Trade-offs

| Decision | Why | The price |
|---|---|---|
| One server for everything | Free, simple, and one address for the page, API and WebSocket | It is a single point of failure, and it limits how many fans can connect |
| The hub reads each ball from the database | Fans see only saved balls, and a restart loses nothing | Extra reads and a short delay for each ball |
| MongoDB | Matches and balls fit documents well, and it has the transactions and unique indexes this app needs | Transactions need Atlas or another replica set, also on your own computer |
| No Redis | One server does not need it | Live chat and leaderboard updates reach only fans on the same server, and rate limits are counted in each server's memory |
| 2.2 seconds between balls | The brief allows 3 at most, so there is room for a slow database or network | More balls, so the free AI quota is used up sooner |
| Simple text first, AI line later | A slow or broken AI never delays a ball | The AI line comes some seconds after the ball |
| 8 balls in one Gemini request | The free tier allows 15 requests a minute, and the demo bowls about 27 balls a minute | The first balls of a group wait longest for their AI line |
| Code calculates, Gemini only words it, and code checks the text | The AI has no numbers of its own to show, and a wrong one is caught before fans see it | No check of free text is perfect. Strict checks also refuse some good texts, and fans then get the plainer text from code |
| Chat goes on if Gemini does not answer in 3 seconds | Fans can still chat | Only the word list guards the chat at that time |
| Login token in the browser's local storage | Simple, and it works for the page and the API | A script injected into the page could read it. A secure cookie would be safer. |

## What breaks first with many fans

The WebSocket connections. One server accepts 200 from the web page and 2,000 to the ball stream. For 100,000 fans, the first steps would be several servers with Redis between them, so that each ball is read once and passed on to all. The README has the [full list](README.md#what-breaks-first-at-100000-fans).

## Where to find it in the code

| Question | File |
|---|---|
| How is a ball scored and saved? | [scoring.js](server/simulator/scoring.js), [playTurn.js](server/simulator/playTurn.js) |
| How does a reconnecting fan catch up? | [ballStream.js](server/realtime/ballStream.js) for the ball stream, [socket.js](server/realtime/socket.js) for the web page |
| How is a prediction locked and scored? | [predictionController.js](server/controllers/predictionController.js), [predictions.js](server/services/predictions.js) |
| How is the AI kept to the facts? | [facts.js](server/services/facts.js), [ask.js](server/services/ask.js), [checkText.js](server/services/checkText.js) |
| How is chat checked? | [moderation.js](server/services/moderation.js), [wordCheck.js](server/services/wordCheck.js) |
