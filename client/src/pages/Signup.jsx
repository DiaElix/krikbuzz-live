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

export default function Signup() {
  const { signup } = useAuth()
  const navigate = useNavigate()
  const [form, setForm] = useState({ name: '', email: '', password: '', confirm: '' })
  const [error, setError] = useState(null)
  const [fieldErrors, setFieldErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)

  function update(field) {
    return (e) => setForm((f) => ({ ...f, [field]: e.target.value }))
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setError(null)
    setFieldErrors({})
    if (form.password !== form.confirm) {
      setError('Passwords do not match.')
      return
    }
    if (form.password.length < 8) {
      setError('Password must be at least 8 characters.')
      return
    }
    setSubmitting(true)
    const result = await signup({ name: form.name, email: form.email, password: form.password })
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
      <h1 className="font-display text-3xl font-semibold text-white">Join Krikbuzz</h1>
      <p className="mt-1 text-sm text-night-400">
        Create an account to make predictions and join the live chat.
      </p>

      <form onSubmit={handleSubmit} className="card card-pad mt-6 space-y-4" noValidate>
        {error && (
          <p role="alert" className="rounded-lg bg-error/15 px-3 py-2 text-sm text-error-light">
            {error}
          </p>
        )}
        <div>
          <label htmlFor="signup-name" className="label">Name</label>
          <input
            id="signup-name"
            type="text"
            autoComplete="name"
            required
            className="input"
            placeholder="Alex Fan"
            value={form.name}
            onChange={update('name')}
            aria-invalid={Boolean(fieldErrors.name)}
            aria-describedby={fieldErrors.name ? 'signup-name-error' : undefined}
          />
          <FieldError id="signup-name-error" message={fieldErrors.name} />
        </div>
        <div>
          <label htmlFor="signup-email" className="label">Email</label>
          <input
            id="signup-email"
            type="email"
            autoComplete="email"
            required
            className="input"
            placeholder="you@example.com"
            value={form.email}
            onChange={update('email')}
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'signup-email-error' : undefined}
          />
          <FieldError id="signup-email-error" message={fieldErrors.email} />
        </div>
        <div>
          <label htmlFor="signup-password" className="label">Password</label>
          <input
            id="signup-password"
            type="password"
            autoComplete="new-password"
            required
            minLength={8}
            className="input"
            placeholder="At least 8 characters"
            value={form.password}
            onChange={update('password')}
            aria-invalid={Boolean(fieldErrors.password)}
            aria-describedby={fieldErrors.password ? 'signup-password-error' : undefined}
          />
          <FieldError id="signup-password-error" message={fieldErrors.password} />
        </div>
        <div>
          <label htmlFor="signup-confirm" className="label">Confirm password</label>
          <input
            id="signup-confirm"
            type="password"
            autoComplete="new-password"
            required
            className="input"
            placeholder="Repeat your password"
            value={form.confirm}
            onChange={update('confirm')}
          />
        </div>
        <button type="submit" className="btn-primary w-full" disabled={submitting}>
          {submitting ? 'Creating account…' : 'Create account'}
        </button>
        <p className="text-center text-sm text-night-400">
          Already have an account?{' '}
          <Link to="/login" className="font-semibold text-pitch-400 hover:text-pitch-300">
            Log in
          </Link>
        </p>
      </form>
    </main>
  )
}
