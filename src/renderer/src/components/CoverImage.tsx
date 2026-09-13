import { useEffect, useState } from 'react'

interface Props {
  coverId: string | null
  size: number
  alt?: string
}

/**
 * 封面图。
 * static/cover 需要 music-token，<img src> 无法自定义头，
 * 因此地址由主进程经本地代理给出（代理已注入 Cookie 并绕过自签证书）。
 */
export function CoverImage({ coverId, size, alt = '' }: Props) {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    // 先清空再取新地址：coverId 从 A 变成 B 时（列表重排、换库），
    // 只在「没有 coverId」分支重置会让 A 的封面一直挂在屏幕上，
    // 直到（甚至超过）B 的 IPC 返回。
    setSrc(null)
    if (!coverId) return
    void window.fnmusic.library.coverUrl(coverId).then((r) => {
      if (cancelled) return
      setSrc(r.ok ? r.value : null)
    })
    return () => { cancelled = true }
  }, [coverId])

  const style = { width: size, height: size, borderRadius: 6 }

  if (!src) {
    return <div className="cover-placeholder" style={style} aria-label={alt} />
  }
  return (
    <img
      className="cover"
      style={style}
      src={src}
      alt={alt}
      loading="lazy"
      // 地址拿到了但图本身取不回来（relay 403、上游 502、封面被删）时
      // 浏览器只会画一个破图图标。回退到占位块即可，不重试——
      // 重试循环会让一个坏 coverId 反复打满本地代理。
      onError={() => setSrc(null)}
    />
  )
}
