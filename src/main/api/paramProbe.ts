import { FnMusicApiError } from './envelope'

/**
 * 「参数名不对」的形状。
 *
 * 这套 API 有一类很坑的失败：参数名写错**不报错**，而是返回 `code 100002
 * invalid arguments`，HTTP 仍然是 200。界面上看到的就是「这个列表是空的」，
 * 而不是「你请求错了」。已归档的两个例子：`lyric/list` 要 `trackGUID`
 * （不是 `guid`）、`search/*` 要 `q`（不是 `keyword`）。
 *
 * `parseEnvelope` 已经把 100002 归成 `kind: 'bad-request'`，判别依据就是它。
 */
export function isBadRequest(err: unknown): boolean {
  return err instanceof FnMusicApiError && err.kind === 'bad-request'
}

export interface ParamProbe {
  /** 按探测结果调用。第一个候选成功后，后续调用直接用缓存的名字。 */
  run<T>(call: (param: string) => Promise<T>): Promise<T>
  /** 已经定下来的参数名；还没探测过时为 null。测试与诊断用。 */
  resolvedParam(): string | null
}

/**
 * 端点参数名探测器。
 *
 * 为什么需要：`/track/album-detail/list` 与 `/track/artist-detail/list` 的
 * 查询参数名在这套 API 里**没有文档**——`docs/api-contract.md` 只记了
 * `lyric/list` 的 `trackGUID` 与 `search/*` 的 `q`，而官方前端 bundle 在鉴权后面，
 * 拿不到（对内网 NAS 发 `x-access-source: app` 会得到 401）。
 *
 * 与其猜死一个名字（猜错的表现是「专辑里一首歌都没有」，且没有任何错误提示），
 * 不如按候选顺序试，谁先成功就用谁，并把结果**缓存**下来：
 * 每个端点只付一次探测成本，之后都是一次请求。
 *
 * 只对 `bad-request` 继续试下一个候选。网络错误 / 401 / 5xx 立刻抛出——
 * 那些跟参数名无关，多试几个名字只会把一次故障放大成三次请求。
 *
 * ⚠️ 前提：这套 API 对「不认识的参数」回 100002。若是回 code 0 + 未过滤的全量
 * 列表，探测就会选中第一个候选（错的）。目前 `lyric/list` 的实测行为支持前者。
 */
export function createParamProbe(candidates: readonly string[]): ParamProbe {
  if (candidates.length === 0) throw new Error('createParamProbe 至少要有一个候选参数名')
  let chosen: string | null = null

  return {
    resolvedParam: () => chosen,

    async run<T>(call: (param: string) => Promise<T>): Promise<T> {
      // 走缓存。但如果这个端点这次不认它了（换了服务器、服务端升级），
      // 清掉缓存重探一次，而不是把这个端点永久钉死在一个过期的名字上。
      if (chosen !== null) {
        try {
          return await call(chosen)
        } catch (err) {
          if (!isBadRequest(err)) throw err
          chosen = null
        }
      }

      let lastBadRequest: unknown = null
      for (const candidate of candidates) {
        try {
          const value = await call(candidate)
          chosen = candidate
          return value
        } catch (err) {
          if (!isBadRequest(err)) throw err
          lastBadRequest = err
        }
      }
      // 全部候选都被判成参数错：把最后一个错误抛出去（它的 message 里带 code）。
      throw lastBadRequest ?? new Error('没有可用的候选参数名')
    },
  }
}