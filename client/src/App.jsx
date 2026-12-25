import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { AuthProvider } from './context/AuthContext'
import Navbar from './components/Navbar'
import MatchCentre from './pages/MatchCentre'
import Login from './pages/Login'
import Signup from './pages/Signup'

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <div className="min-h-screen bg-night-950">
          <Navbar />
          <Routes>
            <Route path="/" element={<MatchCentre />} />
            <Route path="/login" element={<Login />} />
            <Route path="/signup" element={<Signup />} />
            <Route path="/match/:id" element={<MatchCentre />} />
          </Routes>
        </div>
      </AuthProvider>
    </BrowserRouter>
  )
}
