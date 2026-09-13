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

  seek(ms: number): void {
    this.el.currentTime = ms / 1000
  }

  setVolume(v: number): void {
    this.el.volume = Math.max(0, Math.min(1, v))
  }
}
