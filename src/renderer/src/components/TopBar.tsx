import { useAuthStore } from '../stores/authStore'
import { SearchBox } from './SearchBox'

/**
 * 顶栏。
 *
 * 官方把搜索做成一条 44px 高的胶囊，放在**内容列**的顶部（不是侧边栏里），
 * 右侧是账号区。之前搜索框长在侧边栏顶部，那是「侧边栏是个工具面板」的排法；
 * 官方那张图里侧边栏通高、顶部只有品牌，搜索与内容同宽——照着这个改。
 *
 * 搜索框本身一个字符都没改：还是同一个 SearchBox、同一个防抖与提交路径。
 */
export function TopBar() {
  const status = useAuthStore((s) => s.status)

  return (
    <div className="topbar">
      <SearchBox />
      <div className="topbar-spacer" />
      {/* 右侧的账号区。官方这里是头像与几个图标按钮；我们只需要「现在连的是谁」，
          侧边栏底部那份仍然在（那份是登出入口的上下文）。 */}
      <div className="topbar-server" title={status.serverName ?? ''}>
        {status.userName} @ {status.serverName}
      </div>
    </div>
  )
}