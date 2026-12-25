import { runRate } from '../services/matchAdapter'

function TeamBadge({ short, color }) {
  return (
    <span
      className="flex h-11 w-11 items-center justify-center rounded-lg font-display text-lg font-bold text-night-950"
      style={{ backgroundColor: color || '#2bdb8d' }}
      aria-hidden="true"
    >
      {short}
    </span>
  )
}

function oversFromBallNumber(overs) {
  if (typeof overs !== 'number') return overs
  const whole = Math.floor(overs)
  const part = Math.round((overs - whole) * 10)
  return `${whole}.${part}`
}

function Stat({ label, value, highlight }) {
  return (
    <div className="flex flex-col">
      <span className="text-[11px] font-medium uppercase tracking-wider text-night-400">{label}</span>
      <span
        className={`font-mono text-lg font-bold sm:text-xl ${highlight ? 'text-pitch-400' : 'text-white'}`}
      >
        {value}
      </span>
    </div>
  )
}

export default function Scoreboard({ match }) {
  if (!match) return null

  const teams = match.teams || {}
  const innings = match.innings || []
  const current = innings.find((i) => i.number === match.currentInnings) || innings[innings.length - 1]

  const battingTeam = teams[current?.battingTeam]
  const bowlingTeam = teams[current?.bowlingTeam]
  // Before the first innings everything is 0. Later, a missing value is not known.
  const show = (value) => (current ? value ?? '—' : 0)

  return (
    <section className="card overflow-hidden" aria-label="Live scoreboard">
      <div className="flex items-center justify-between border-b border-night-800 bg-night-900 px-4 py-2.5">
        <span className="card-title">{match.format} · {match.venue}</span>
        {match.status === 'live' && (
          <span className="flex items-center gap-1.5 rounded-full bg-error/15 px-2.5 py-1 text-xs font-bold uppercase tracking-wider text-error-light">
            <span className="h-1.5 w-1.5 rounded-full bg-error-light animate-pulse-dot" aria-hidden="true" />
            Live
          </span>
        )}
      </div>

      <div className="card-pad">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <TeamBadge short={battingTeam?.short || '—'} color={battingTeam?.color} />
            <div>
              <p className="font-display text-xl font-semibold text-white sm:text-2xl">
                {battingTeam?.name || '—'}
              </p>
              <p className="text-xs text-night-400">vs {bowlingTeam?.name || '—'}</p>
            </div>
          </div>
          <div className="text-right animate-score-pop" key={`${current?.runs}-${current?.wickets}`}>
            <p className="font-mono text-3xl font-bold text-white sm:text-5xl">
              {show(current?.runs)}
              <span className="text-night-400">/</span>
              {show(current?.wickets)}
            </p>
            <p className="font-mono text-sm text-pitch-400">{oversFromBallNumber(show(current?.overs))} ov</p>
          </div>
        </div>

        <div className="mt-5 grid grid-cols-3 gap-3 rounded-lg border border-night-800 bg-night-850 p-3.5">
          <Stat label="Run rate" value={runRate(current)} highlight />
          <Stat label="Innings" value={current && current.number == null ? '—' : `#${current?.number ?? 1}`} />
          <Stat
            label="Target"
            value={current?.target ? current.target : '—'}
          />
        </div>

        <div className="mt-4 flex items-center justify-between text-xs text-night-400">
          <span>
            Batting: <span className="font-medium text-night-200">{battingTeam?.name || '—'}</span>
          </span>
          <span>
            Bowling: <span className="font-medium text-night-200">{bowlingTeam?.name || '—'}</span>
          </span>
        </div>
      </div>
    </section>
  )
}
