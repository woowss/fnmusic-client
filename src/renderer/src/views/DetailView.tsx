import { useEffect } from 'react'
import type { DetailTarget } from '@shared/types'
import { TrackList } from '../components/TrackList'
import { useDetailStore } from '../stores/detailStore'
import { useDetailPlayAllStore } from '../stores/detailPlayAllStore'
import { useNavStore } from '../stores/navStore'

/**
 * 专辑 / 歌手的详情页：页头是实体本身（封面 + 名字 + 副标题 + 播放全部），
 * 下面就是这个实体名下的曲目表。
 *
 * 两者共用一个组件、一个列表实例（见 detailStore）：它们形状完全一样
 * （都是 `Paged<Track>`），差异只有「问哪个端点」，而那已经在请求层分流了。
 */
export function DetailView({ target }: { target: DetailTarget }) {
  const closeDetail = useNavStore((s) => s.closeDetail)
  const playAllLoading = useDetailPlayAllStore((s) => s.playAllLoading)
  const playAllError = useDetailPlayAllStore((s) => s.playAllError)
  const playAllLoaded = useDetailPlayAllStore((s) => s.playAllLoaded)
  const playAll = useDetailPlayAllStore((s) => s.playAll)

  /**
   * 挂载时把这个列表**清空再取第 1 页**。
   *
   * 不清空的话，从专辑 A 点进专辑 B 时列表里还留着 A 的曲目：`load(1)` 是
   * 「成功后才替换」，在响应回来之前屏幕上显示的是 A 的歌单——标题已经是 B 了。
   * reset() 同时递增代次，A 那次还在飞的请求落地时会被丢掉。
   *
   * 依赖是空的：detail 列表在 ContentArea 里带了 key，换实体必然重新挂载。
   */
  useEffect(() => {
    useDetailPlayAllStore.getState().resetForView()
    const s = useDetailStore.getState()
    s.reset()
    void s.load(1)
    return () => {
      useDetailPlayAllStore.getState().cancelPlayAll()
      useDetailStore.getState().reset()
    }
  }, [])

  function onBack(): void {
    useDetailPlayAllStore.getState().cancelPlayAll()
    useDetailStore.getState().reset()
    closeDetail()
  }

  return (
    <TrackList
      useList={useDetailStore}
      title={target.name}
      emptyText={target.kind === 'album' ? '这张专辑里还没有曲目' : '这位歌手名下还没有曲目'}
      // 加载与 reset 上面已经做了；交给 TrackList 的自动加载会再发一次
      //（那次会被在途守卫记成「被丢弃的重新开始」，落地后再补发一次）。
      autoLoad={false}
      detail={{
        coverId: target.coverId,
        subtitle: target.subtitle,
        onBack,
        onPlayAll: () => void playAll(),
        playAllLoading,
        playAllLoaded,
        playAllError,
      }}
    />
  )
}
