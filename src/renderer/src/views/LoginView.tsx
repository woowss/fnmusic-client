import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useAuthStore } from '../stores/authStore'

export function LoginView() {
  const { status, loading, error, login, clearError } = useAuthStore()
  const [origin, setOrigin] = useState('')
  const [accessCode, setAccessCode] = useState('')
  const [username, setUsername] = useState(status.savedUsername ?? '')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(status.rememberPassword)

  // status 是挂载后才异步取回的（App 的 useEffect → refresh），首帧拿到的还是 INITIAL，
  // 所以 useState 的初值接不到 savedUsername / rememberPassword。
  // 等它回来预填一次，且只填用户尚未改动的字段。
  const prefilled = useRef(false)
  const savedUsername = status.savedUsername
  const savedRemember = status.rememberPassword

  useEffect(() => {
    if (prefilled.current) return
    if (savedUsername === null && !savedRemember) return
    prefilled.current = true
    if (savedUsername !== null) setUsername((cur) => (cur === '' ? savedUsername : cur))
    if (savedRemember) setRemember(true)
  }, [savedUsername, savedRemember])

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    await login({ origin: origin.trim(), accessCode, username, password, rememberPassword: remember })
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={onSubmit}>
        <h1>fnMusic</h1>
        <p className="login-sub">连接你自建的飞牛音乐</p>

        <label>
          服务器地址
          <input
            value={origin}
            onChange={(e) => { setOrigin(e.target.value); clearError() }}
            placeholder="https://192.168.1.10:5666"
            autoComplete="off"
          />
        </label>

        <label>
          访问码
          <input
            type="password"
            value={accessCode}
            onChange={(e) => { setAccessCode(e.target.value); clearError() }}
            autoComplete="off"
          />
        </label>

        <label>
          用户名
          <input
            value={username}
            onChange={(e) => { setUsername(e.target.value); clearError() }}
            autoComplete="username"
          />
        </label>

        <label>
          密码
          <input
            type="password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); clearError() }}
            autoComplete="current-password"
          />
        </label>

        <label className="login-checkbox">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          记住密码（使用系统密钥加密存储）
        </label>

        {error && <div className="login-error">{error}</div>}

        <button type="submit" disabled={loading}>
          {loading ? '连接中…' : '登录'}
        </button>
      </form>
    </div>
  )
}
