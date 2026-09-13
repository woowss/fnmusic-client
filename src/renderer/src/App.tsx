import { useEffect } from 'react'
import { useAuthStore } from './stores/authStore'
import { LoginView } from './views/LoginView'

export default function App() {
  const status = useAuthStore((s) => s.status)
  const refresh = useAuthStore((s) => s.refresh)

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!status.loggedIn) return <LoginView />

  return (
    <div style={{ padding: 24 }}>
      已登录：{status.userName} @ {status.serverName}
    </div>
  )
}
