import { Link, NavLink } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'

function LiveDot() {
  return <span className="h-2 w-2 rounded-full bg-pitch-400 animate-pulse-dot" aria-hidden="true" />
}

export default function Navbar() {
  const { user, isAuthenticated, logout } = useAuth()

  const navLinkClass = ({ isActive }) =>
    `rounded-md px-3 py-1.5 text-sm font-medium transition-colors duration-150 ${
      isActive ? 'bg-night-800 text-white' : 'text-night-300 hover:bg-night-800/60 hover:text-white'
    }`

  return (
    <header className="sticky top-0 z-40 border-b border-night-800 bg-night-950/90 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-3 px-4">
        <Link to="/" className="flex items-center gap-2" aria-label="Krikbuzz Live home">
          <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-pitch-500 font-display text-lg font-bold text-night-950">
            K
          </span>
          <span className="font-display text-xl font-semibold uppercase tracking-wide text-white">
            Krikbuzz<span className="text-pitch-400"> Live</span>
          </span>
        </Link>

        <nav className="flex items-center gap-1" aria-label="Main navigation">
          <NavLink to="/" className={navLinkClass} end>
            Match Centre
          </NavLink>
          {isAuthenticated ? (
            <div className="flex items-center gap-2">
              <span className="hidden items-center gap-2 rounded-md bg-night-800 px-3 py-1.5 text-sm text-night-200 sm:flex">
                <LiveDot />
                {user?.name || user?.email}
              </span>
              <button type="button" onClick={logout} className="btn-secondary px-3 py-1.5">
                Sign out
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <NavLink to="/login" className={navLinkClass}>
                Log in
              </NavLink>
              <NavLink
                to="/signup"
                className="btn-primary px-3 py-1.5"
              >
                Sign up
              </NavLink>
            </div>
          )}
        </nav>
      </div>
    </header>
  )
}
