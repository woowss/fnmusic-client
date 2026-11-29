import { useAuthStore } from '../stores/authStore'
import { useNavStore } from '../stores/navStore'
import { useNasSaveStore } from '../stores/nasSaveStore'
import { useMusicPipeStore } from '../stores/musicPipeStore'
import { SearchBox } from './SearchBox'

/**
 * 顶栏。
 *
 * 左侧为搜索胶囊；右侧保持克制，仅在有后台入库任务运行时展示一枚活动胶囊，
 * 与当前连接的服务器在线状态。导航入口统一收敛在左侧边栏，避免顶栏与侧栏重复拥挤。
 */
export function TopBar() {
  const status = useAuthStore((s) => s.status)
  const section = useNavStore((s) => s.section)
  const setSection = useNavStore((s) => s.setSection)
  const savingCount = useNasSaveStore((s) => Object.keys(s.savingSongIds).length)
  const advancing = useNasSaveStore((s) => s.advancing)
  const batchRunning = useNasSaveStore((s) => s.batchRunning)
  const pipeRunning = useMusicPipeStore((s) => Boolean(s.snapshot?.running))
  const nasBusy = savingCount > 0 || advancing || batchRunning

  return (
    <div className="topbar">
      <SearchBox />
      <div className="topbar-spacer" />
      {pipeRunning && section !== 'local-pipe' && (
        <button
          type="button"
          className="topbar-activity"
          onClick={() => setSection('local-pipe')}
          title="查看正在运行的本地 NCM 入库任务"
        >
          <span className="topbar-activity-dot" aria-hidden="true" />
          <span>本地入库运行中</span>
        </button>
      )}
      {nasBusy && section !== 'nas-save' && (
        <button
          type="button"
          className="topbar-activity"
          onClick={() => setSection('nas-save')}
          title="查看正在进行的网易云保存任务"
        >
          <span className="topbar-activity-dot" aria-hidden="true" />
          <span>{savingCount > 0 ? `正在保存到 NAS (${savingCount})` : '保存到 NAS 进行中'}</span>
        </button>
      )}
      <div className="topbar-server" title={status.serverName ?? ''}>
        <span className="topbar-server-dot" aria-hidden="true" />
        <span className="topbar-server-text">{status.userName} @ {status.serverName}</span>
      </div>
    </div>
  )
}