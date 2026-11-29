import { useEffect } from 'react'
import { useAuthStore } from './stores/authStore'
import { useNasSaveStore } from './stores/nasSaveStore'
import { useMusicPipeStore } from './stores/musicPipeStore'
import { usePlayerStore } from './stores/playerStore'
import { useNowPlayingStore } from './stores/nowPlayingStore'
import { useNavStore } from './stores/navStore'
import { useNowPlayingReporter } from './hooks/useNowPlayingReporter'
import { LoginView } from './views/LoginView'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { ContentArea } from './components/ContentArea'
import { PlayerBar } from './components/PlayerBar'
import { QueuePanel } from './components/QueuePanel'
import { NowPlayingView } from './views/NowPlayingView'

/**
 * 分区的环境光。
 *
 * 官方每个路由有一层自己的渐变（收藏偏橙、最近偏绿、曲库是紫黑），由封面主色
 * 算出来。我们没有「页面主色」这回事，就按栏目录色——同一套语言的固定版，
 * 切换时只换这一层，底色渐变不动。
 */
const GLOW: Partial<Record<string, string>> = {
  favorites: 'likes',
  history: 'recent',
  'nas-save': 'recent',
  'local-pipe': 'recent',
}

export default function App() {
  const status = useAuthStore((s) => s.status)
  const boot = useAuthStore((s) => s.boot)
  const booting = useAuthStore((s) => s.booting)
  const section = useNavStore((s) => s.section)
  const nasSaveNotice = useNasSaveStore((s) => s.notice)
  // 只订阅播放栏是否需要显示，不订阅 position/duration：
  // 进度每几百毫秒变一次，订阅了会让整个外壳跟着重渲染。
  // 刚加入队列但还没开始播放时也要为播放栏留出空间。
  const hasPlayerBar = usePlayerStore((s) => s.current !== null || s.queue.length > 0)

  // 开机只跑一次（依赖为空）：取状态、必要时用落盘的凭据自动登录。
  // 绝不能挂到 status 上——那样用户一点「退出登录」，状态一变就会
  // 立刻被自动登录顶回去，退出按钮等于失灵。
  useEffect(() => {
    void boot()
  }, [boot])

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

  // 所有播放浮层共用一个 Escape 仲裁点：队列在歌词页上方时先关闭队列，
  // 下一次 Escape 才关闭歌词页，避免两个独立监听器同时消费同一次按键。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return

      const player = usePlayerStore.getState()
      if (player.queueOpen) {
        event.preventDefault()
        player.setQueueOpen(false)
        return
      }

      const nowPlaying = useNowPlayingStore.getState()
      if (nowPlaying.open) {
        event.preventDefault()
        nowPlaying.hide()
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useNowPlayingReporter()

  useEffect(() => {
    return window.fnmusic.musicPipe.onEvent((event) => {
      useMusicPipeStore.getState().applyEvent(event)
    })
  }, [])

  useEffect(() => {
    return window.fnmusic.nasSave.onAutoSyncEvent((event) => {
      useNasSaveStore.getState().applyAutoSyncEvent(event)
    })
  }, [])

  useEffect(() => {
    if (!status.loggedIn) {
      useNasSaveStore.getState().reset()
      useMusicPipeStore.getState().reset()
    }
  }, [status.loggedIn])

  // 开机页。必须挡在登录表单前面：有已保存凭据时，先渲染空表单再自动登录，
  // 用户看到的是「密码框空着 → 闪一下 → 进主界面」，跟没记住一模一样。
  if (booting) {
    return (
      <div className="boot-screen">
        <div className="boot-logo" aria-hidden="true">
          <svg viewBox="0 0 16 16">
            <path d="M6.2 12.3a2 2 0 1 1-1.3-1.9V4.1l6-1.4v2.1l-4.7 1.1z" fill="currentColor" />
          </svg>
        </div>
        <p className="boot-text">正在登录…</p>
      </div>
    )
  }

  if (!status.loggedIn) return <LoginView />

  return (
    // data-glow / data-player-visible 是纯表现的开关：
    // 前者换分区环境光，后者让内容区在有播放栏时底部让出一块空间
    // （播放栏是浮在内容上方的胶囊，最后几行会钻到它下面）。
    <div
      className="app-shell"
      data-glow={GLOW[section]}
      data-player-visible={hasPlayerBar ? 'true' : 'false'}
    >
      <div className="app-body">
        <Sidebar />
        {/* 顶栏（搜索）只盖内容这一列，侧边栏是通高的——与官方一致：
            官方的品牌区在侧边栏顶部，搜索胶囊在内容列顶部、同一水平线上。 */}
        <div className="main-col">
          {status.credentialWarning && (
            <div className="login-error credential-warning" role="alert">
              {status.credentialWarning}
            </div>
          )}
          <TopBar />
          {/* 滚动容器 `.content-area` 在 ContentArea 内部：分区切换时要归零 scrollTop，
              只有拿到那个节点的地方做得到（见 ContentArea 的注释）。 */}
          <ContentArea />
          {/* 播放栏置于 .main-col 底部居中：避免在标准桌面宽度下侵入左侧边栏。 */}
          <PlayerBar />
        </div>
      </div>
      {/* 全屏播放页（歌词）。常挂在这里、由它自己按开关决定渲不渲染：
          关掉时它是 null，所以不占任何布局。 */}
      <NowPlayingView />
      {/* 队列属于应用级浮层，必须压在全屏歌词页上方，也只渲染这一份。 */}
      <QueuePanel />
      {nasSaveNotice && (
        <div className="download-toast" role="status" aria-live="polite">
          <span>{nasSaveNotice}</span>
          <button
            type="button"
            className="download-toast-link"
            onClick={() => {
              useNasSaveStore.getState().clearNotice()
              useNavStore.getState().setSection('nas-save')
            }}
          >
            查看
          </button>
        </div>
      )}
    </div>
  )
}
