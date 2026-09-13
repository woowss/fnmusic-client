import { useAuthStore } from '../stores/authStore'
import { useNavStore, type NavSection } from '../stores/navStore'
import { SearchBox } from './SearchBox'

/**
 * 侧边栏图标。内联 SVG，不引图标库：
 * 一共五个 16×16 的线框图形，为此拉一个依赖不值得（也要多一次供应链审查）。
 * 一律 currentColor + fill:none，颜色跟着 `.sidebar-item` 的文字色走，
 * 选中态不需要额外规则。
 */
function Icon({ name }: { name: 'tracks' | 'albums' | 'artists' | 'favorites' | 'history' }) {
  const paths: Record<typeof name, string> = {
    // 列表
    tracks: 'M3 4h10M3 8h10M3 12h6',
    // 九宫格
    albums: 'M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM9 9h4v4H9z',
    // 人像
    artists: 'M8 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3.5 14c0-2.2 2-3.5 4.5-3.5s4.5 1.3 4.5 3.5',
    // 心
    favorites: 'M8 13.2 3.6 8.8a2.7 2.7 0 0 1 3.8-3.8L8 5.6l.6-.6a2.7 2.7 0 0 1 3.8 3.8z',
    // 时钟（历史）
    history: 'M8 4.5V8l2.5 1.5M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5',
  }
  return (
    <svg className="sidebar-item-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d={paths[name]} fill="none" stroke="currentColor" strokeWidth="1.4"
        strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

const ITEMS: { key: NavSection; label: string; icon: 'tracks' | 'albums' | 'artists' | 'favorites' | 'history' }[] = [
  { key: 'tracks', label: '全部曲目', icon: 'tracks' },
  { key: 'albums', label: '专辑', icon: 'albums' },
  { key: 'artists', label: '艺术家', icon: 'artists' },
  { key: 'favorites', label: '我的收藏', icon: 'favorites' },
  { key: 'history', label: '播放历史', icon: 'history' },
]

export function Sidebar() {
  const { section, setSection } = useNavStore()
  const { status, logout } = useAuthStore()

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">fnMusic</div>

      <SearchBox />

      {/* 分组标签。五个入口是同一种东西（曲库的五个视角），给它们一个标题，
          侧边栏就不再是一串孤立的按钮。它不是 .sidebar-item，所以
          「侧边栏有哪些栏目」的那套断言读到的仍然只有那五项。 */}
      <div className="sidebar-group">音乐库</div>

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
            <Icon name={it.icon} />
            <span className="sidebar-item-label">{it.label}</span>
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
