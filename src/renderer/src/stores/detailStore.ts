import type { DetailTarget, Paged, Result, Track } from '@shared/types'
import { createPagedList } from './pagedList'
import { useNavStore } from './navStore'
import { PAGE_SIZE } from './libraryStore'

/** 没有目标却发了请求：只可能出现在视图与导航状态不一致时，返回一个明确的失败。 */
function noTarget(): Result<Paged<Track>> {
  return {
    ok: false,
    error: { kind: 'unknown', code: null, status: null, message: '没有选中专辑或歌手' },
  }
}

function invalidPage(): Result<Paged<Track>> {
  return {
    ok: false,
    error: { kind: 'unknown', code: null, status: null, message: '详情曲目分页响应格式无效' },
  }
}

function isPagedTracks(value: unknown): value is Paged<Track> {
  if (typeof value !== 'object' || value === null) return false
  const page = value as Record<string, unknown>
  return Array.isArray(page.list)
    && typeof page.total === 'number'
    && Number.isFinite(page.total)
    && page.total >= 0
}

function sameTarget(a: DetailTarget | null, b: DetailTarget): boolean {
  return a?.kind === b.kind && a.guid === b.guid
}

/** 详情分页与完整播放共用同一端点选择和响应校验。 */
export async function fetchDetailPage(
  target: DetailTarget,
  page: number,
  size: number,
): Promise<Result<Paged<Track>>> {
  if (!sameTarget(useNavStore.getState().detail, target)) return Promise.resolve(noTarget())
  const result = target.kind === 'album'
    ? await window.fnmusic.library.albumTracks(target.guid, page, size)
    : await window.fnmusic.library.artistTracks(target.guid, page, size)
  if (!result.ok) return result
  return isPagedTracks(result.value) ? result : invalidPage()
}

/**
 * 详情曲目列表。专辑与歌手共用**同一个**列表实例：它们互斥（同一时刻只可能
 * 在看其中一个），各建一个只会多出一份需要同步 reset 的状态。
 *
 * 请求闭包在**发起时**才读 `navStore.detail`，而不是把目标提前塞进来：
 * 列表实例是模块级的、活得比任何一个详情视图都长，而目标每次点击都会变。
 * 目标存在 navStore 里（而不是这里再存一份），所以「界面显示的是哪张专辑」
 * 与「请求去取哪张专辑」必然同源——不会出现标题已经是 B、回来的却是 A 的曲目。
 */
export const detailPaged = createPagedList<Track>({
  fetch: (page, size) => {
    const t = useNavStore.getState().detail
    if (!t) return Promise.resolve(noTarget())
    return fetchDetailPage(t, page, size)
  },
  pageSize: PAGE_SIZE,
})

export const useDetailStore = detailPaged.useStore
