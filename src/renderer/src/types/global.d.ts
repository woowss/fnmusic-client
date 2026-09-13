import type { FnMusicBridge } from '../../../preload/index'

declare global {
  interface Window {
    fnmusic: FnMusicBridge
  }
}

export {}
