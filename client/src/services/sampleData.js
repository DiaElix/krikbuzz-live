import { DEMO_MATCH_ID } from '../config'

// ---------------------------------------------------------------------------
// TEMPORARY SAMPLE DATA
// ---------------------------------------------------------------------------
// This module exists ONLY so the UI can be developed visually while the
// backend is not reachable. Everything here is isolated: delete this file and
// remove the `SAMPLE_*` / `sampleData` usages in App.jsx, MatchCentre.jsx and
// useMatchSocket.js to go fully live.
// ---------------------------------------------------------------------------

export const SAMPLE_MATCH = {
  _id: DEMO_MATCH_ID,
  name: 'Northern Strikers vs Coastal Kings',
  format: 'T20',
  venue: 'Riverside Arena, Wellington',
  status: 'live',
  teams: {
    A: { name: 'Northern Strikers', short: 'NS', color: '#2bdb8d' },
    B: { name: 'Coastal Kings', short: 'CK', color: '#2e90fa' },
  },
  innings: [
    {
      number: 1,
      battingTeam: 'A',
      bowlingTeam: 'B',
      runs: 148,
      wickets: 4,
      overs: 16.3,
      target: 176,
    },
  ],
  currentInnings: 1,
}

// seq is the ball sequence number the WebSocket protocol uses.
export const SAMPLE_BALLS = [
  { seq: 1, innings: 1, over: 16, ballInOver: 1, runs: 1, wicket: false, extra: null, batsman: 'R Sharma', bowler: 'J Patel', commentary: 'Worked off the pads towards midwicket, easy single.' },
  { seq: 2, innings: 1, over: 16, ballInOver: 2, runs: 0, wicket: false, extra: null, batsman: 'K Allen', bowler: 'J Patel', commentary: 'Dot ball. Good length outside off, defended to point.' },
  { seq: 3, innings: 1, over: 16, ballInOver: 3, runs: 4, wicket: false, extra: null, boundary: true, batsman: 'K Allen', bowler: 'J Patel', commentary: 'FOUR! Cracked through the covers, no chance for the fielder.' },
  { seq: 4, innings: 1, over: 16, ballInOver: 4, runs: 1, wicket: false, extra: null, batsman: 'R Sharma', bowler: 'J Patel', commentary: 'Dabbed to third man for one.' },
  { seq: 5, innings: 1, over: 16, ballInOver: 5, runs: 0, wicket: true, extra: null, batsman: 'K Allen', bowler: 'J Patel', dismissal: 'Caught at deep midwicket', commentary: 'WICKET! Skied it trying to go big, swallowed at deep midwicket.' },
  { seq: 6, innings: 1, over: 16, ballInOver: 6, runs: 0, wicket: false, extra: null, batsman: 'D Mensah', bowler: 'J Patel', commentary: 'New batter sees off the final delivery of the over.' },
  { seq: 7, innings: 1, over: 17, ballInOver: 1, runs: 2, wicket: false, extra: null, batsman: 'R Sharma', bowler: 'T Okafor', commentary: 'Pushed into the gap at cover, they come back for the second.' },
  { seq: 8, innings: 1, over: 17, ballInOver: 2, runs: 6, wicket: false, extra: null, boundary: true, batsman: 'D Mensah', bowler: 'T Okafor', commentary: 'SIX! Picked the length early and launched it over deep midwicket.' },
  { seq: 9, innings: 1, over: 17, ballInOver: 3, runs: 1, wicket: false, extra: 'wide', batsman: 'D Mensah', bowler: 'T Okafor', commentary: 'Wide down the leg side.' },
  { seq: 10, innings: 1, over: 17, ballInOver: 3, runs: 0, wicket: false, extra: null, batsman: 'D Mensah', bowler: 'T Okafor', commentary: 'Beaten by the slower ball, keeper collects.' },
  { seq: 11, innings: 1, over: 17, ballInOver: 4, runs: 1, wicket: false, extra: null, batsman: 'R Sharma', bowler: 'T Okafor', commentary: 'Single to long-off.' },
  { seq: 12, innings: 1, over: 17, ballInOver: 5, runs: 4, wicket: false, extra: null, boundary: true, batsman: 'D Mensah', bowler: 'T Okafor', commentary: 'FOUR! Flicked fine, races away to the boundary rope.' },
  { seq: 13, innings: 1, over: 17, ballInOver: 6, runs: 3, wicket: false, extra: null, batsman: 'R Sharma', bowler: 'T Okafor', commentary: 'Driven to deep cover, great running makes it three.' },
]

export const SAMPLE_LEADERBOARD = [
  { rank: 1, name: 'Priya M.', points: 240, correctPredictions: 9 },
  { rank: 2, name: 'Dan K.', points: 215, correctPredictions: 8 },
  { rank: 3, name: 'Aisha R.', points: 190, correctPredictions: 7 },
  { rank: 4, name: 'Marco V.', points: 165, correctPredictions: 6 },
  { rank: 5, name: 'Leah T.', points: 130, correctPredictions: 5 },
]

export const SAMPLE_CHAT = [
  { id: 'c1', user: 'Priya M.', text: 'That over changed everything. 20 off it!', createdAt: new Date(Date.now() - 8 * 60000).toISOString() },
  { id: 'c2', user: 'Dan K.', text: 'Strikers need 28 off 20. Very gettable with Mensah in.', createdAt: new Date(Date.now() - 6 * 60000).toISOString() },
  { id: 'c3', user: 'Aisha R.', text: 'Okafor has bowled brilliantly at the death tonight.', createdAt: new Date(Date.now() - 4 * 60000).toISOString() },
]

// One fake ball every 8s, replaying a looping synthetic over so the live
// wiring (scoreboard, feed, chips) can be seen moving without a backend.
export function makeSampleBallEmitter(onBall, { startSeq = 13 } = {}) {
  let seq = startSeq
  const template = SAMPLE_BALLS.filter((b) => b.over === 17)
  const timer = setInterval(() => {
    const base = template[seq % template.length]
    seq += 1
    onBall({
      ...base,
      seq,
      over: 18,
      ballInOver: ((seq - 1) % 6) + 1,
      batsman: base.batsman,
      bowler: 'T Okafor',
      commentary: `[sample] ${base.commentary}`,
    })
  }, 8000)
  return () => clearInterval(timer)
}
