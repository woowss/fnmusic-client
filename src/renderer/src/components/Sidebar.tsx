import { Fragment, useEffect, useState } from 'react'
import { useAuthStore } from '../stores/authStore'
import { useNavStore, type NavSection } from '../stores/navStore'
import { usePlaylistStore } from '../stores/playlistStore'
import { useNasSaveStore } from '../stores/nasSaveStore'
import { useMusicPipeStore } from '../stores/musicPipeStore'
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

const SIDEBAR_COLLAPSED_KEY = 'fnmusic.sidebarCollapsed'

function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function Sidebar() {
  const [collapsed, setCollapsed] = useState(readSidebarCollapsed)
  const { section, setSection } = useNavStore()
  const playlistTarget = useNavStore((s) => s.playlistTarget)
  const { status, logout } = useAuthStore()
  const playlists = usePlaylistStore((s) => s.playlists)
  const playlistsLoading = usePlaylistStore((s) => s.playlistsLoading)
  const playlistsError = usePlaylistStore((s) => s.playlistsError)
  const playlistsLastPage = usePlaylistStore((s) => s.playlistsLastPage)
  const loadPlaylists = usePlaylistStore((s) => s.loadPlaylists)
  const nasBusy = useNasSaveStore(
    (s) => Object.keys(s.savingSongIds).length > 0 || s.advancing || s.batchRunning,
  )
  const pipeRunning = useMusicPipeStore((s) => Boolean(s.snapshot?.running))

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0')
      } catch {
        // Ignore storage errors in restricted environments
      }
      return next
    })
  }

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
    <aside className="sidebar" data-collapsed={collapsed ? 'true' : 'false'}>
      <div className="sidebar-brand">
        <BrandLogo />
        <span className="sidebar-brand-name">fnMusic</span>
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
                title={it.label}
                onClick={() => setSection(it.key)}
              >
                <Icon name={it.icon} />
                <span className="sidebar-item-label">{it.label}</span>
              </button>
            ))}
          </Fragment>
        ))}
        <div className="sidebar-group">扩展工具</div>
        <button
          type="button"
          className={`sidebar-utility-btn${section === 'nas-save' ? ' sidebar-utility-btn--active' : ''}`}
          aria-current={section === 'nas-save' ? 'page' : undefined}
          title="网易云 → NAS"
          onClick={() => setSection('nas-save')}
        >
          <svg className="sidebar-utility-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M4.5 11.5h7a2.5 2.5 0 0 0 .4-5 3.6 3.6 0 0 0-7-.6A2.8 2.8 0 0 0 4.5 11.5ZM8 7v4.5m0 0-1.6-1.6M8 11.5l1.6-1.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className="sidebar-item-label">网易云 → NAS</span>
          {nasBusy && <span className="sidebar-live-dot" aria-label="任务运行中" />}
        </button>
        <button
          type="button"
          className={`sidebar-utility-btn${section === 'local-pipe' ? ' sidebar-utility-btn--active' : ''}`}
          aria-current={section === 'local-pipe' ? 'page' : undefined}
          title="本地 NCM → NAS"
          onClick={() => setSection('local-pipe')}
        >
          <svg className="sidebar-utility-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M3.5 11.5v-7a1 1 0 0 1 1-1h4l3 3v5a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1Zm4.5-8v3h3M5.8 9.2h4.4m-2.2-2.2v4.4"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className="sidebar-item-label">本地 NCM → NAS</span>
          {pipeRunning && <span className="sidebar-live-dot" aria-label="流水线运行中" />}
        </button>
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
        <button className="sidebar-logout" onClick={() => void logout()} title="退出登录">
          退出登录
        </button>
        <button
          type="button"
          className="sidebar-collapse-btn"
          onClick={toggleCollapsed}
          aria-label={collapsed ? '展开侧边栏' : '收起侧边栏'}
          aria-expanded={!collapsed}
          title={collapsed ? '展开侧边栏' : '收起侧边栏'}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M10 3.5 5.5 8l4.5 4.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className="sidebar-collapse-label">{collapsed ? '展开' : '收起'}</span>
        </button>
      </div>
    </aside>
  )
}
