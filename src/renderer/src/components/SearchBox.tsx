import { useState, type FormEvent } from 'react'
import { useNavStore } from '../stores/navStore'
import { searchTracks } from '../stores/libraryStore'

/**
 * 侧边栏搜索框。
 *
 * 提交（回车 / 点按钮）后调 searchTracks(q) 并把分区切到 search。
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

  async function submit(e: FormEvent) {
    e.preventDefault()
    const query = value.trim()
    if (query === '') return
    // 先切分区再等结果：搜索是「换个地方看结果」，不是「原地转圈」。
    // 结果页此刻渲染的是 searchPaged 的 loading 态。
    setSection('search')
    setBusy(true)
    try {
      await searchTracks(query)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="search-box" onSubmit={(e) => void submit(e)} role="search">
      <svg className="search-box-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M10.5 10.5 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <input
        className="search-input"
        type="search"
        placeholder="搜索曲目…"
        aria-label="搜索曲目"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      {/* 加载态：提交到结果落地之间给出反馈。searchTracks 的 promise
          在「第 1 页落地」时才 resolve，所以这段时间恰好就是真实的等待。 */}
      {busy && <span className="search-busy">搜索中…</span>}
    </form>
  )
}
