/**
 * 加载失败提示。三个视图（曲目 / 专辑 / 艺术家）共用一套。
 *
 * 两种形态共用同一个组件：一行都没加载出来时是整屏错误（className="view-error"），
 * 已有内容时是列表上方的行内提示条（className="view-error-banner"）。
 *
 * 两种形态都**必须**带「重试」按钮：错误只会在同资源的新的加载调用里被清掉，
 * 没有按钮用户就只能重启应用。开机时 NAS 不可达（第一次请求就失败）是最常见的失败，
 * 恰恰是最需要重试的那种。
 *
 * 按钮的 disabled 一律接该资源的 loading：loading 还没复位时重复点没有意义，
 * 而 loading 卡在 true（R11 修过的那种）必须从按钮的可点状态上就能看出来。
 */
export function LoadError({ className, message, disabled, onRetry }: {
  className: string
  message: string
  disabled: boolean
  onRetry: () => void
}) {
  return (
    <div className={className} role="alert">
      <span className="view-error-text">加载失败：{message}</span>
      <button className="retry" onClick={onRetry} disabled={disabled}>
        重试
      </button>
    </div>
  )
}
