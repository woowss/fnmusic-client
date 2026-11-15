import { Fragment, useEffect } from 'react'
import { useAuthStore } from '../stores/authStore'
import { useNavStore, type NavSection } from '../stores/navStore'
import { usePlaylistStore } from '../stores/playlistStore'
import { CoverImage } from './CoverImage'

/**
 * 侧边栏图标。内联 SVG，不引图标库：
 * 一共五个 18×18 的线框图形，为此拉一个依赖不值得（也要多一次供应链审查）。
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

/**
 * 品牌 logo（官方那个红色圆角方块 + 白色音符）。
 *
 * 刻意**不带** `sidebar-item-icon` 这个类：侧边栏图标有一组「五个图标都渲染出来了」
 * 的断言，logo 混进去会让那个数变成 6，而那五项的语义也跟 logo 无关。
 */
function BrandLogo() {
  return (
    <div className="sidebar-logo" aria-hidden="true">
      <svg viewBox="0 0 16 16">
        <path
          d="M6.2 12.3a2 2 0 1 1-1.3-1.9V4.1l6-1.4v2.1l-4.7 1.1z"
          fill="currentColor"
        />
      </svg>
    </div>
  )
}

type Item = {
  key: NavSection
  label: string
  icon: 'tracks' | 'albums' | 'artists' | 'favorites' | 'history'
}

/**
 * 分组。
 *
 * 官方侧边栏是分组的（首页/收藏/最近 一组，专辑/歌手/风格/音乐库 一组，歌单一组）。
 * 这里按同样的思路把五个入口分成「曲库的视角」与「我自己的」两拨，
 * 顺序与之前完全一致——顺序本身是一组断言，不该被这次改版动到。
 */
const GROUPS: { label: string; items: Item[] }[] = [
  {
    label: '音乐库',
    items: [
      { key: 'tracks', label: '全部曲目', icon: 'tracks' },
      { key: 'albums', label: '专辑', icon: 'albums' },
      { key: 'artists', label: '艺术家', icon: 'artists' },
    ],
  },
  {
    label: '我的',
    items: [
      { key: 'favorites', label: '我的收藏', icon: 'favorites' },
      { key: 'history', label: '播放历史', icon: 'history' },
    ],
  },
]

export function Sidebar() {
  const { section, setSection } = useNavStore()
  const playlistTarget = useNavStore((s) => s.playlistTarget)
  const { status, logout } = useAuthStore()
  const playlists = usePlaylistStore((s) => s.playlists)
  const playlistsLoading = usePlaylistStore((s) => s.playlistsLoading)
  const playlistsError = usePlaylistStore((s) => s.playlistsError)
  const playlistsLastPage = usePlaylistStore((s) => s.playlistsLastPage)
  const loadPlaylists = usePlaylistStore((s) => s.loadPlaylists)

  useEffect(() => {
    if (status.loggedIn && playlistsLastPage === 0 && !playlistsLoading && playlistsError === null) {
      void loadPlaylists()
    }
  }, [
    loadPlaylists,
    playlistsError,
    playlistsLastPage,
    playlistsLoading,
    status.loggedIn,
    status.savedOrigin,
    status.serverName,
    status.userName,
  ])

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <BrandLogo />
        fnMusic
      </div>

      {/* 一个 <nav> 包住全部分组：普通栏目仍是五项；歌单标题与动态歌单使用各自的类名。 */}
      <nav className="sidebar-nav">
        {GROUPS.map((g) => (
          <Fragment key={g.label}>
            <div className="sidebar-group">{g.label}</div>
            {g.items.map((it) => (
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
          </Fragment>
        ))}
        <div className="sidebar-playlist-group">
          <button
            type="button"
            className={`sidebar-group-link${section === 'playlists' && !playlistTarget ? ' sidebar-group-link--active' : ''}`}
            aria-current={section === 'playlists' && !playlistTarget ? 'page' : undefined}
            onClick={() => setSection('playlists')}
          >
            歌单
          </button>
          {playlists.map((playlist) => (
            <button
              type="button"
              className={`sidebar-playlist-item${playlistTarget?.guid === playlist.guid ? ' sidebar-playlist-item--active' : ''}`}
              key={playlist.guid}
              aria-current={playlistTarget?.guid === playlist.guid ? 'page' : undefined}
              title={playlist.name}
              onClick={() => useNavStore.getState().openPlaylist(playlist)}
            >
              <CoverImage coverId={playlist.coverId} size={26} alt="" />
              <span>{playlist.name}</span>
            </button>
          ))}
          {playlistsLoading && playlists.length === 0 && (
            <div className="sidebar-playlists-status" aria-live="polite">正在加载…</div>
          )}
          {!playlistsLoading && playlistsLastPage > 0 && playlists.length === 0 && !playlistsError && (
            <div className="sidebar-playlists-status">暂无歌单</div>
          )}
          {playlistsError && (
            <div className="sidebar-playlists-error" role="alert" title={playlistsError}>
              <span>歌单加载失败</span>
              <button type="button" onClick={() => void loadPlaylists()} disabled={playlistsLoading}>重试</button>
            </div>
          )}
          {playlistsLoading && playlists.length > 0 && (
            <div className="sidebar-playlists-status" aria-live="polite">正在加载更多…</div>
          )}
        </div>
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
