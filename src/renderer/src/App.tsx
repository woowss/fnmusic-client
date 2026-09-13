import { useEffect } from 'react'
import { useAuthStore } from './stores/authStore'
import { LoginView } from './views/LoginView'
import { Sidebar } from './components/Sidebar'
import { ContentArea } from './components/ContentArea'
import { PlayerBar } from './components/PlayerBar'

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
        {/* 滚动容器 `.content-area` 在 ContentArea 内部：分区切换时要归零 scrollTop，
            只有拿到那个节点的地方做得到（见 ContentArea 的注释）。 */}
        <ContentArea />
      </div>
      <PlayerBar />
    </div>
  )
}
