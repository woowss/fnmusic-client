export interface AudioEngineEvents {
  onTime(ms: number): void
  onDuration(ms: number): void
  onEnded(): void
  onError(message: string): void
  onPlayingChange(playing: boolean): void
}

/**
 * HTML5 Audio 封装。
 * 音频源为本地代理地址，代理已注入 Cookie 并透传 Range，
 * 因此拖动进度条会触发新的 Range 请求，不会重新下载整个文件。
 */
export class AudioEngine {
  private el: HTMLAudioElement
  private events: AudioEngineEvents

  constructor(events: AudioEngineEvents) {
    this.events = events
    this.el = new Audio()
    this.el.preload = 'auto'

    this.el.addEventListener('timeupdate', () => {
      this.events.onTime(this.el.currentTime * 1000)
    })
    this.el.addEventListener('loadedmetadata', () => {
      this.events.onDuration(this.el.duration * 1000)
    })
    this.el.addEventListener('ended', () => this.events.onEnded())
    this.el.addEventListener('play', () => this.events.onPlayingChange(true))
    this.el.addEventListener('pause', () => this.events.onPlayingChange(false))
    // 这条文案会**先**落地，随后 play() 的拒绝带着浏览器的英文 DOMException
    // （实测是 `Failed to load because no supported source was found.`）到达。
    // 调用方因此只在错误槽位还空着的时候才写自己那句，否则这里就成了死代码。
    this.el.addEventListener('error', () => {
      const code = this.el.error?.code
      this.events.onError(`音频加载失败（code ${code ?? 'unknown'}）`)
    })
  }

  load(url: string): void {
    this.el.src = url
    this.el.load()
  }

  async play(): Promise<void> {
    await this.el.play()
  }

  pause(): void {
    this.el.pause()
  }

  /**
   * 停下并**断开当前音源**。
   *
   * 与 `pause()` 的区别是「换曲失败」这类场景要的：只是暂停的话，
   * 元素里还留着上一首的地址与进度，界面换成新曲目之后两者对不上。
   *
   * 为什么是 removeAttribute + load()，而不是 `src = ''`：空字符串会被当成
   * 一个取不到的地址，元素立刻抛 MediaError（code 4），调用方刚清掉的错误
   * 会被这条 error 事件重新点亮。移除 src 后元素回到 NETWORK_EMPTY，
   * 只发 emptied，不发 error。
   */
  stop(): void {
    this.el.pause()
    this.el.removeAttribute('src')
    this.el.load()
  }

  seek(ms: number): void {
    this.el.currentTime = ms / 1000
  }

  setVolume(v: number): void {
    this.el.volume = Math.max(0, Math.min(1, v))
  }
}
