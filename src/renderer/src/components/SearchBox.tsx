import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavStore } from '../stores/navStore'
import { searchTracks } from '../stores/libraryStore'

/**
 * 停止输入多久之后自动查询。
 *
 * 计划写的是「回车**或**停止输入后」——两条触发器都要有。防抖窗口同时决定
 * 「逐键不查」与「停手 300ms 再查」之间的手感：再短会把连打当成分次查询，
 * 再长会让「打字停下来」这件事感觉不到。
 */
const DEBOUNCE_MS = 300

/**
 * 侧边栏搜索框。
 *
 * 提交（回车 / 点按钮 / 停止输入）后调 searchTracks(q) 并把分区切到 search。
 * 参数名是 `q` —— 由主进程的 IPC 层负责拼（EP.searchTrack + { q }），
 * 这里不自己拼查询串，渲染进程也不该有第二条发请求的路径。
 *
 * 空查询不切分区：用户清空输入框后按回车，期望是「什么都不做」，
 * 而不是被扔进一个永远空的搜索结果页。
 */
export function SearchBox() {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const setSection = useNavStore((s) => s.setSection)

  /** 待触发的防抖定时器。回车提交时**必须**能取消它，见 submit()。 */
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /**
   * 正在飞的查询词（落地后清空）。
   *
   * 防抖与回车是两条通往同一个 go() 的路：用户敲完立刻按回车时，定时器还没到期、
   * 回车又已经发生。取消定时器（submit 里）挡掉的是「回车之后定时器才醒」；
   * 这个 ref 挡掉的是「定时器先醒了、请求还在飞，回车又打一次同一个词」——
   * 后者会 reset() 再 load(1)，两次响应落到同一个列表上。
   */
  const inFlightRef = useRef<string | null>(null)
  /** 递增令牌：只有最后发出的那次查询有权复位 busy 与 inFlightRef。 */
  const seqRef = useRef(0)

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  // 卸载时清掉在途定时器，避免在已卸载的组件上 setState。
  useEffect(() => clearTimer, [])

  /**
   * 唯一发请求的出口（回车 / 防抖 / 之后再加的触发器都走这里）。
   *
   * 刻意**不**按「与上一次查询词相同就跳过」去重：重复提交同一个词是一次
   * 真实的用户动作，它必须把滚动位置与列表重置掉（见 ContentArea 的 listKey）。
   * 去重只针对「同一个词还在飞」这一种并发情形。
   */
  function go(raw: string) {
    const query = raw.trim()
    if (query === '') return
    if (inFlightRef.current === query) return
    const seq = ++seqRef.current
    inFlightRef.current = query
    // 先切分区再等结果：搜索是「换个地方看结果」，不是「原地转圈」。
    // 结果页此刻渲染的是 searchPaged 的 loading 态。
    setSection('search')
    setBusy(true)
    void searchTracks(query).finally(() => {
      // 期间又发了别的查询：那次查询接管 busy 与 inFlightRef，这里不再插手。
      if (seq !== seqRef.current) return
      inFlightRef.current = null
      setBusy(false)
    })
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    // 回车与防抖只能有一个发出去：先把待触发的定时器取消。
    clearTimer()
    go(value)
  }

  function change(next: string) {
    setValue(next)
    clearTimer()
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      go(next)
    }, DEBOUNCE_MS)
  }

  return (
    <form className="search-box" onSubmit={submit} role="search">
      <svg className="search-box-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M10.5 10.5 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <input
        className="search-input"
        type="search"
        placeholder="搜索歌曲、专辑或艺术家…"
        aria-label="搜索歌曲、专辑或艺术家"
        value={value}
        onChange={(e) => change(e.target.value)}
      />
      {/* 加载态：提交到结果落地之间给出反馈。searchTracks 的 promise
          在「第 1 页落地」时才 resolve，所以这段时间恰好就是真实的等待。 */}
      {busy && <span className="search-busy">搜索中…</span>}
    </form>
  )
}
