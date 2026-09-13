import { useAuthStore } from '../stores/authStore'
import { useNavStore, type NavSection } from '../stores/navStore'

const ITEMS: { key: NavSection; label: string }[] = [
  { key: 'tracks', label: '全部曲目' },
  { key: 'albums', label: '专辑' },
  { key: 'artists', label: '艺术家' },
]

export function Sidebar() {
  const { section, setSection } = useNavStore()
  const { status, logout } = useAuthStore()

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">fnMusic</div>

      <nav className="sidebar-nav">
        {ITEMS.map((it) => (
          <button
            key={it.key}
            className={`sidebar-item${section === it.key ? ' sidebar-item--active' : ''}`}
            // `sidebar-item--active` 只是视觉的：屏幕阅读器从这一串 <button> 里
            // 听不出哪个是「当前所在」。aria-current="page" 是这个语义的标准表达，
            // 未选中的项不写这个属性（而不是写 "false"）。
            aria-current={section === it.key ? 'page' : undefined}
            onClick={() => setSection(it.key)}
          >
            {it.label}
          </button>
        ))}
      </nav>

      <div className="sidebar-footer">
        <div className="sidebar-server" title={status.serverName ?? ''}>
          {status.userName} @ {status.serverName}
        </div>
        <button className="sidebar-logout" onClick={() => void logout()}>
          退出登录
        </button>
      </div>
    </aside>
  )
}
