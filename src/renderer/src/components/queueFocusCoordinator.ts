import { usePlayerStore } from '../stores/playerStore'

let queueOpener: HTMLElement | null = null

/** 保存打开队列的实际按钮，关闭时将焦点还给仍在文档中的按钮。 */
export function toggleQueueFrom(opener: HTMLElement): void {
  const player = usePlayerStore.getState()
  if (player.queueOpen) {
    player.setQueueOpen(false)
    return
  }

  queueOpener = opener
  player.setQueueOpen(true)
}

export function restoreQueueFocus(): void {
  const opener = queueOpener
  queueOpener = null
  if (opener?.isConnected) opener.focus()
}
