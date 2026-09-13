import { useEffect } from 'react'
import { useAuthStore } from './stores/authStore'
import { LoginView } from './views/LoginView'
import { TracksView } from './views/TracksView'

export default function App() {
  const status = useAuthStore((s) => s.status)
  const refresh = useAuthStore((s) => s.refresh)

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!status.loggedIn) return <LoginView />

  return (
    <div className="app-shell">
      <main className="content-area">
        <TracksView />
      </main>
    </div>
  )
}
