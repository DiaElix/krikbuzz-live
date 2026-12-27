// Turns the backend's answers into the data that the match components expect. These
// functions only convert: they load nothing and use no React.
//
// The backend sends null for a value it does not know. null never becomes 0 here.

const TEAM_COLORS = ['#2bdb8d', '#2e90fa']
const BALLS_PER_OVER = 6
const RECENT_OVERS = 6
const OVERS = 20 // in a T20 innings

const EXTRAS = { wide: 'wide', noBall: 'no-ball', bye: 'bye', legBye: 'leg-bye' }
const EXTRA_LABELS = { wide: 'wd', 'no-ball': 'nb', bye: 'b', 'leg-bye': 'lb' }

const DISMISSALS = {
  bowled: 'Bowled',
  caught: 'Caught',
  lbw: 'LBW',
  runOut: 'Run out',
  stumped: 'Stumped',
  hitWicket: 'Hit wicket',
}

// The commentary about a whole innings or match, not about its ball.
const SUMMARY_TITLES = { inningsBreak: 'Innings break', matchResult: 'Result' }

const isId = (value) => typeof value === 'string' && value !== ''

// `score` is the answer of GET /api/matches/:id/score.
export function toMatch({ match, innings, current }) {
  const teams = {}
  ;[match.team1, match.team2].forEach((team, index) => {
    if (!isId(team?._id)) return // a deleted team is null
    teams[team._id] = { name: team.name, short: team.shortName, color: TEAM_COLORS[index] }
  })
  const nameOf = (team) => team?.name || 'Unknown team'

  return {
    _id: match._id,
    name: `${nameOf(match.team1)} vs ${nameOf(match.team2)}`,
    format: match.format,
    venue: match.venue,
    status: match.status,
    result: match.result,
    isSimulated: match.isSimulated === true,
    teams,
    innings: innings.map((entry) => ({
      id: entry.inningsId,
      number: entry.inningsNumber,
      battingTeam: entry.battingTeam,
      bowlingTeam: entry.bowlingTeam,
      runs: entry.runs,
      wickets: entry.wickets,
      overs: entry.overs,
      balls: entry.balls,
      target: isCurrent(entry, current) ? current.target : null,
    })),
    currentInnings: current?.inningsNumber ?? match.currentInnings,
    nextOver: match.status === 'live' ? nextOverOf(innings, current) : null,
  }
}

// The next over that has not started, as { innings, over } with 0 for the first over, or null.
// Between two overs nobody is bowling. The server has the same rule (services/predictions.js).
function nextOverOf(innings, current) {
  const entry = innings.find((one) => isCurrent(one, current))
  if (entry?.balls == null) return null
  const over = Math.floor(entry.balls / BALLS_PER_OVER) + (current.bowler ? 1 : 0)
  if (over < OVERS) return { innings: entry.inningsNumber, over }
  return entry.inningsNumber === 1 ? { innings: 2, over: 0 } : null
}

const isCurrent = (entry, current) =>
  current != null && entry.inningsNumber != null && entry.inningsNumber === current.inningsNumber

// Only real IDs get in, so a ball without an innings ID never finds an innings.
const inningsNumbers = (innings) =>
  new Map(
    innings.filter(({ inningsId }) => isId(inningsId)).map((i) => [i.inningsId, i.inningsNumber])
  )

// Whether a ball names an innings that the score does not have. Loading the score again
// cannot help a ball without any ID, so that does not count.
export function hasUnknownInnings(deliveries, innings) {
  const known = inningsNumbers(innings)
  return deliveries.some(({ inningsId }) => isId(inningsId) && !known.has(inningsId))
}

// `teams` are the answers of GET /api/teams/:id, or null for a team that is gone.
export function toPlayerNames(teams) {
  const players = teams.flatMap((team) => team?.players ?? [])
  return new Map(players.filter(({ _id }) => isId(_id)).map(({ _id, name }) => [_id, name]))
}

const isSummary = ({ eventType }) => Object.hasOwn(SUMMARY_TITLES, eventType)

// Joins the balls with their commentary. Returns the balls, and as `notes` every text that
// does not describe a ball: the toss, the innings break and the result.
export function toFeed({ deliveries, commentary, innings, playerNames }) {
  const numbers = inningsNumbers(innings)
  const sequences = new Set(deliveries.map(({ sequence }) => sequence))
  const texts = new Map()
  const notes = []

  commentary.forEach((entry, index) => {
    const { _id, sequence, eventType, text } = entry
    if (!text) return
    // Without a type, a text could be a summary, so it is not put in the ball's mouth.
    if (sequences.has(sequence) && eventType != null && !isSummary(entry)) {
      texts.set(sequence, [...(texts.get(sequence) ?? []), text])
      return
    }
    const title = SUMMARY_TITLES[eventType] ?? (sequence === 0 ? 'Before the match' : 'Update')
    notes.push({ key: _id ?? `${sequence}-${index}`, seq: sequence, title, text })
  })

  const balls = deliveries.map((delivery) => {
    const nameOf = (id) => (isId(id) ? playerNames.get(id) ?? null : null)
    const batsman = nameOf(delivery.batter)
    const bowler = nameOf(delivery.bowler)
    // The feed shows "Bowler to Batter" itself, and the text starts with the same words.
    const start = `${bowler} to ${batsman}: `
    const text = (texts.get(delivery.sequence) ?? []).join(' ')
    return {
      seq: delivery.sequence,
      inningsId: isId(delivery.inningsId) ? delivery.inningsId : null,
      innings: isId(delivery.inningsId) ? numbers.get(delivery.inningsId) ?? null : null,
      over: delivery.overNumber == null ? null : delivery.overNumber + 1, // the first is 0
      ballInOver: delivery.ballNumber,
      runs: delivery.runs, // off the bat
      extras: delivery.extras,
      extra: EXTRAS[delivery.extraType] ?? null,
      wicket: delivery.isWicket === true,
      dismissal: dismissalOf(delivery, nameOf),
      batsman,
      bowler,
      commentary: text.startsWith(start) ? text.slice(start.length) : text,
    }
  })
  return { balls, notes }
}

// A run out can dismiss the batter at the other end, so then the name is needed.
function dismissalOf({ isWicket, wicketType, batter, dismissedPlayer }, nameOf) {
  if (!isWicket) return null
  const how = DISMISSALS[wicketType] ?? 'Out'
  const name = dismissedPlayer === batter ? null : nameOf(dismissedPlayer)
  return name ? `${how} (${name})` : how
}

// ---- What the components show ----

// The round chip of a ball, as { className, label }.
export function ballChip(ball) {
  const { runs, extras, extra, wicket } = ball
  if (wicket) return { className: 'chip-wicket', label: 'W' }
  let className = 'chip-dot'
  if (runs >= 6) className = 'chip-six'
  else if (runs >= 4) className = 'chip-four'
  else if (runs > 0 || extras > 0) className = 'chip-run'

  if (!extra) return { className, label: runs == null ? '?' : String(runs) }
  // "wd" and "nb" mean the usual single run. More are shown in front: "3wd", "6nb", "2lb".
  const count = extra === 'no-ball' ? runs : extras
  const isPlain = extra === 'wide' ? !(count > 1) : !(count > 0)
  return { className, label: `${isPlain ? '' : count}${EXTRA_LABELS[extra] ?? ''}` }
}

// Balls without an innings or over are never put together: each gets its own group.
function groupKey({ seq, inningsId, innings, over }) {
  const ownInnings = inningsId ?? innings
  return ownInnings == null || over == null ? `ball-${seq}` : `${ownInnings}-${over}`
}

// The latest overs, newest first, with the balls of each in order.
export function recentOvers(balls, count = RECENT_OVERS) {
  const groups = new Map()
  for (const ball of [...balls].sort((a, b) => a.seq - b.seq)) {
    const key = groupKey(ball)
    if (!groups.has(key)) {
      groups.set(key, { key, innings: ball.innings ?? null, over: ball.over ?? null, balls: [] })
    }
    groups.get(key).balls.push(ball)
  }
  return [...groups.values()].reverse().slice(0, count)
}

// Overs such as 16.3 mean 16 overs and 3 balls, so they cannot be used as a number.
function ballsBowled({ balls, overs }) {
  if (balls != null) return balls
  if (overs == null) return null
  const whole = Math.floor(overs)
  return whole * BALLS_PER_OVER + Math.round((overs - whole) * 10)
}

// Runs per over as text, or a dash if it is not known.
export function runRate(innings) {
  if (!innings) return '0.00'
  const balls = ballsBowled(innings)
  if (balls == null || innings.runs == null) return '—'
  return balls === 0 ? '0.00' : ((innings.runs * BALLS_PER_OVER) / balls).toFixed(2)
}
