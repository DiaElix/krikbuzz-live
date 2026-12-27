import { useParams, useSearchParams } from 'react-router-dom'
import { useMatchSocket } from '../hooks/useMatchSocket'
import { useMatchAi } from '../hooks/useMatchAi'
import Scoreboard from '../components/Scoreboard'
import InningsSummaries from '../components/InningsSummaries'
import BallFeed from '../components/BallFeed'
import CommentaryFeed from '../components/CommentaryFeed'
import PredictionPanel from '../components/PredictionPanel'
import Leaderboard from '../components/Leaderboard'
import ChatPanel from '../components/ChatPanel'
import AskMatch from '../components/AskMatch'
import { DEMO_MATCH_ID } from '../config'

const STATUS_CONFIG = {
  live: { label: 'Live', dot: 'bg-pitch-400', text: 'text-pitch-400' },
  connecting: { label: 'Connecting…', dot: 'bg-ember-400', text: 'text-ember-300' },
  delayed: { label: 'Updates delayed', dot: 'bg-ember-400', text: 'text-ember-300' },
  reconnecting: { label: 'Reconnecting…', dot: 'bg-ember-400', text: 'text-ember-300' },
  unavailable: { label: 'No live updates', dot: 'bg-night-400', text: 'text-night-300' },
  // A saved match is never updated, so it must not say "Live".
  off: { label: 'Saved match', dot: 'bg-night-400', text: 'text-night-300' },
  sample: { label: 'Sample data', dot: 'bg-ember-400', text: 'text-ember-300' },
}

function ConnectionBadge({ status }) {
  const cfg = STATUS_CONFIG[status]
  return (
    <span
      className="flex items-center gap-2 rounded-full border border-night-700 bg-night-850 px-3 py-1.5 text-xs font-semibold"
      role="status"
    >
      <span
        className={`h-2 w-2 rounded-full ${cfg.dot} ${status === 'live' ? 'animate-pulse-dot' : ''}`}
        aria-hidden="true"
      />
      <span className={cfg.text}>{cfg.label}</span>
    </span>
  )
}

function PageSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="h-48 animate-pulse rounded-xl bg-night-800" />
      <div className="h-40 animate-pulse rounded-xl bg-night-800" />
      <div className="h-64 animate-pulse rounded-xl bg-night-800" />
    </div>
  )
}

// Shown instead of the match. Without onRetry, trying again would not help.
function MatchProblem({ title, message, isRetrying, onRetry }) {
  return (
    <main className="mx-auto max-w-2xl px-4 py-16 text-center">
      <h1 className="font-display text-2xl font-semibold text-white">{title}</h1>
      <p className="mt-2 text-sm text-night-300" role="status">{message}</p>
      {onRetry && (
        <>
          <p className="mt-2 text-xs text-night-400">This page keeps trying by itself.</p>
          <button
            type="button"
            className="btn-secondary mt-4"
            onClick={onRetry}
            disabled={isRetrying}
          >
            {isRetrying ? 'Trying…' : 'Try again now'}
          </button>
        </>
      )}
    </main>
  )
}

export default function MatchCentre() {
  const { id } = useParams()
  const [searchParams] = useSearchParams()
  const matchId = id || DEMO_MATCH_ID
  const {
    phase,
    match,
    balls,
    notes,
    error,
    isRetrying,
    live,
    leaderboard,
    isSampleMode,
    retry,
    subscribeExtras,
  } = useMatchSocket(matchId, { sample: searchParams.get('sample') === '1' })

  const { lines, summaries } = useMatchAi(matchId, isSampleMode ? null : match, subscribeExtras)

  if (phase === 'notFound') return <MatchProblem title="Match unavailable" message={error} />
  if (phase === 'waiting' || phase === 'unavailable') {
    return (
      <MatchProblem
        title={phase === 'waiting' ? 'Waiting for the first match' : 'Match unavailable'}
        message={error}
        isRetrying={isRetrying}
        onRetry={retry}
      />
    )
  }

  if (!match) {
    return (
      <main className="mx-auto max-w-6xl px-4 py-6">
        <PageSkeleton />
      </main>
    )
  }

  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-semibold text-white sm:text-3xl">
            {match?.name || 'Match Centre'}
          </h1>
          <p className="text-sm text-night-400">{match?.venue}</p>
        </div>
        <ConnectionBadge status={isSampleMode ? 'sample' : live} />
      </div>

      {isSampleMode && (
        <p className="mb-4 rounded-lg border border-ember-700/40 bg-ember-900/20 px-4 py-2.5 text-sm text-ember-200">
          Showing sample data for visual development. None of it comes from the backend.
        </p>
      )}

      {match.isSimulated && !isSampleMode && (
        <p className="mb-4 rounded-lg border border-night-700 bg-night-850 px-4 py-2.5 text-sm text-night-200">
          <strong className="font-semibold text-white">Simulated match.</strong> The team and player names are
          real, but every ball, score and result is made up.
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Scoreboard match={match} />
          <InningsSummaries summaries={summaries} matchId={match._id} />
          <BallFeed balls={balls} />
          <CommentaryFeed balls={balls} notes={notes} lines={lines} />
        </div>

        <div className="space-y-4">
          <PredictionPanel
            matchId={matchId}
            nextOver={match.nextOver ?? null}
            leaderboard={leaderboard}
            isSampleMode={isSampleMode}
          />
          <Leaderboard matchId={matchId} latest={leaderboard} />
          <ChatPanel
            matchId={matchId}
            isLive={live === 'live' || live === 'delayed'}
            subscribeExtras={subscribeExtras}
            isSampleMode={isSampleMode}
          />
          <AskMatch matchId={matchId} />
        </div>
      </div>
    </main>
  )
}
