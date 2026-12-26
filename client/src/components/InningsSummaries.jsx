// The summary and 3 highlights of each innings that has ended, the newest first.
export default function InningsSummaries({ summaries, matchId }) {
  if (summaries.length === 0) return null
  // The next demo match starts at once, so these can still be about the one before.
  const isOld = summaries.every((summary) => summary.matchId !== matchId)

  return (
    <section className="card card-pad" aria-label="Innings summary">
      <h2 className="card-title mb-3">
        Innings summary{isOld && ' of the last match'}
      </h2>
      <div className="space-y-5">
        {[...summaries].reverse().map(({ inningsNumber, team, summary, highlights, source }) => (
          <article key={inningsNumber}>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-white">
              Innings {inningsNumber}: {team}
              {source === 'ai' && (
                <span className="rounded-full bg-pitch-500/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-pitch-400">
                  AI
                </span>
              )}
            </h3>
            <p className="mt-1 text-sm leading-relaxed text-night-200">{summary}</p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-night-300 marker:text-pitch-400">
              {highlights.map((highlight) => (
                <li key={highlight}>{highlight}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </section>
  )
}
