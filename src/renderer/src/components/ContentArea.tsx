import { useEffect, useRef } from 'react'
import { useNavStore, type NavSection } from '../stores/navStore'
import { TracksView } from '../views/TracksView'
import { AlbumsView } from '../views/AlbumsView'
import { ArtistsView } from '../views/ArtistsView'

function sectionView(section: NavSection) {
  switch (section) {
    case 'albums':
      return <AlbumsView />
    case 'artists':
      return <ArtistsView />
    case 'tracks':
    default:
      return <TracksView />
  }
}

/**
 * 内容区。
 *
 * 滚动容器（`.content-area`）就在这里，而不是在 `App` 里包一层：
 * 它**从不重挂载**（换分区只换里面的视图），所以 `scrollTop` 会跨分区带过去——
 * 在专辑页滚到底再点「全部曲目」，曲目表会从半截开始显示。
 * 归零必须发生在「分区变了」这一刻，只有拿着这个 DOM 节点的这里做得到。
 */
export function ContentArea() {
  const section = useNavStore((s) => s.section)
  const areaRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (areaRef.current) areaRef.current.scrollTop = 0
  }, [section])

  return (
    <main className="content-area" ref={areaRef}>
      {sectionView(section)}
    </main>
  )
}
