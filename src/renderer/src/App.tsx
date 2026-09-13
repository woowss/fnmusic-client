import { useEffect } from 'react'
import { useAuthStore } from './stores/authStore'
import { LoginView } from './views/LoginView'
import { Sidebar } from './components/Sidebar'
import { ContentArea } from './components/ContentArea'

export default function App() {
  const status = useAuthStore((s) => s.status)
  const refresh = useAuthStore((s) => s.refresh)

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!status.loggedIn) return <LoginView />

  return (
    <div className="app-shell">
      <div className="app-body">
        <Sidebar />
        <main className="content-area">
          <ContentArea />
        </main>
      </div>
    </div>
  )
}
