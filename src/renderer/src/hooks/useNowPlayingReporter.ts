import { useEffect } from 'react'
import { usePlayerStore } from '../stores/playerStore'

/** 把当前播放信息同步给主进程（托盘提示、系统媒体控制） */
export function useNowPlayingReporter(): void {
  const current = usePlayerStore((s) => s.current)
  const playing = usePlayerStore((s) => s.playing)

  useEffect(() => {
    if (!current) return
    window.fnmusic.system.setNowPlaying({
      title: current.title,
      artist: current.artists.map((a) => a.name).join('、'),
      album: current.album?.name ?? '',
      playing,
    })
  }, [current, playing])
}
