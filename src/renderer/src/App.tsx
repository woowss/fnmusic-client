import { useEffect } from 'react'
import { useAuthStore } from './stores/authStore'
import { usePlayerStore } from './stores/playerStore'
import { useNowPlayingReporter } from './hooks/useNowPlayingReporter'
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

  // 主进程发来的播放指令（托盘菜单 / 全局媒体键）。
  // 一律经 playerStore 走与界面按钮同一条路径——指令只描述「做什么」，
  // 不做任何状态推断，免得两处各自维护一套播放状态。
  useEffect(() => {
    return window.fnmusic.player.onCommand((cmd) => {
      const p = usePlayerStore.getState()
      if (cmd === 'toggle') p.toggle()
      else if (cmd === 'next') void p.next()
      else void p.prev()
    })
  }, [])

  useNowPlayingReporter()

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
