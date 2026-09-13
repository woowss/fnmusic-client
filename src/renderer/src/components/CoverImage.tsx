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
    if (!coverId) {
      setSrc(null)
      return
    }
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
  return <img className="cover" style={style} src={src} alt={alt} loading="lazy" />
}
