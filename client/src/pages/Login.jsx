import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'

function FieldError({ id, message }) {
  if (!message) return null
  return (
    <p id={id} className="mt-1 text-xs text-error-light first-letter:uppercase">
      {message}
    </p>
  )
}

export default function Login() {
  const { login } = useAuth()
  const navigate = useNavigate()
  const [form, setForm] = useState({ email: '', password: '' })
  const [error, setError] = useState(null)
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()
    setError(null)
    setFieldErrors({})
    setSubmitting(true)
    const result = await login(form)
    setSubmitting(false)
    if (result.ok) {
      navigate('/')
    } else {
      setError(result.error)
      setFieldErrors(result.fieldErrors)
    }
  }

  return (
    <main className="mx-auto flex max-w-md flex-col px-4 py-12">
      <h1 className="font-display text-3xl font-semibold text-white">Welcome back</h1>
      <p className="mt-1 text-sm text-night-400">Log in to predict, chat and climb the leaderboard.</p>

      <form onSubmit={handleSubmit} className="card card-pad mt-6 space-y-4" noValidate>
        {error && (
          <p role="alert" className="rounded-lg bg-error/15 px-3 py-2 text-sm text-error-light">
            {error}
          </p>
        )}
        <div>
          <label htmlFor="login-email" className="label">Email</label>
          <input
            id="login-email"
            type="email"
            autoComplete="email"
            required
            className="input"
            placeholder="you@example.com"
            value={form.email}
            onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'login-email-error' : undefined}
          />
          <FieldError id="login-email-error" message={fieldErrors.email} />
        </div>
        <div>
          <label htmlFor="login-password" className="label">Password</label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            required
            className="input"
            placeholder="••••••••"
            value={form.password}
            onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
            aria-invalid={Boolean(fieldErrors.password)}
            aria-describedby={fieldErrors.password ? 'login-password-error' : undefined}
          />
          <FieldError id="login-password-error" message={fieldErrors.password} />
        </div>
        <button type="submit" className="btn-primary w-full" disabled={submitting}>
          {submitting ? 'Logging in…' : 'Log in'}
        </button>
        <p className="text-center text-sm text-night-400">
          New here?{' '}
          <Link to="/signup" className="font-semibold text-pitch-400 hover:text-pitch-300">
            Create an account
          </Link>
        </p>
      </form>
    </main>
  )
}
