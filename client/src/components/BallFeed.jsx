import { Fragment } from 'react'
import { ballChip, recentOvers } from '../services/matchAdapter'

function OverGroup({ over, balls }) {
  return (
    <div className="flex items-center gap-3">
      <span className="w-14 shrink-0 font-mono text-xs font-medium text-night-400">
        Over {over ?? '?'}
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        {balls.map((ball) => {
          const { className, label } = ballChip(ball)
          return (
            <span key={ball.seq} className={className} title={ball.commentary || ''}>
              {label}
            </span>
          )
        })}
      </div>
    </div>
  )
}

export default function BallFeed({ balls }) {
  if (!balls.length) {
    return (
      <section className="card card-pad" aria-label="Recent overs">
        <h2 className="card-title mb-3">Recent overs</h2>
        <p className="text-sm text-night-400">No balls yet. The feed will start with the first delivery.</p>
      </section>
    )
  }

  const overs = recentOvers(balls)
  // The innings are named only if that is needed to tell the overs apart.
  const isMixed = overs.some(({ innings }) => innings === null || innings !== overs[0].innings)

  return (
    <section className="card card-pad" aria-label="Recent overs">
      <h2 className="card-title mb-3">Recent overs</h2>
      <div className="space-y-3">
        {overs.map(({ key, innings, over, balls: overBalls }, index) => (
          <Fragment key={key}>
            {isMixed && (index === 0 || innings !== overs[index - 1].innings) && (
              <p className="text-[11px] font-medium uppercase tracking-wider text-night-400">
                {innings === null ? 'Innings unknown' : `Innings ${innings}`}
              </p>
            )}
            <OverGroup over={over} balls={overBalls} />
          </Fragment>
        ))}
      </div>
    </section>
  )
}
