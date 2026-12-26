import { ballChip } from '../services/matchAdapter'

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

// `line` is the AI commentary of this ball, if there is one.
function BallRow({ ball, line }) {
  const { className, label } = ballChip(ball)
  return (
    <li className="flex gap-3 border-b border-night-800/70 py-3 last:border-0 animate-fade-up">
      <span className={`mt-0.5 ${className}`}>{label}</span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-white">
          {ball.bowler || 'Bowler'} to {ball.batsman || 'Batter'}
          {ball.wicket && ball.dismissal ? (
            <span className="text-error-light"> · {ball.dismissal}</span>
          ) : null}
        </p>
        <p className="mt-0.5 text-sm leading-relaxed text-night-300">
          {line ?? (ball.commentary || 'No commentary for this delivery.')}
          {line && (
            <span className="ml-2 rounded-full bg-pitch-500/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-pitch-400">
              AI
            </span>
          )}
        </p>
      </div>
    </li>
  )
}

// A text about the match and not about one ball, such as the innings break.
function NoteRow({ note }) {
  return (
    <li className="flex gap-3 border-b border-night-800/70 py-3 last:border-0 animate-fade-up">
      <span className="mt-0.5 chip-dot" aria-hidden="true">•</span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-pitch-400">{note.title}</p>
        <p className="mt-0.5 text-sm leading-relaxed text-night-300">{note.text}</p>
      </div>
    </li>
  )
}

export default function CommentaryFeed({ balls, notes = [], lines = new Map() }) {
  // Newest first. A note was written after the ball with the same number, so it comes first.
  const rows = [
    ...notes.map((note) => ({ seq: note.seq, note })),
    ...balls.map((ball) => ({ seq: ball.seq, ball })),
  ]
  const latest = rows
    .sort((a, b) => b.seq - a.seq)
    .slice(0, 20)

  return (
    <section className="card card-pad" aria-label="Ball-by-ball commentary">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="card-title">Commentary</h2>
        <span className="text-xs text-night-400">{balls.length} balls</span>
      </div>
      {latest.length === 0 ? (
        <p className="text-sm text-night-400">Commentary will appear here once the match begins.</p>
      ) : (
        <ul className="divide-y divide-night-800/50">
          {latest.map(({ seq, ball, note }) =>
            ball ? <BallRow key={seq} ball={ball} line={lines.get(seq)} /> : <NoteRow key={note.key} note={note} />
          )}
        </ul>
      )}
    </section>
  )
}

export { formatTime }
