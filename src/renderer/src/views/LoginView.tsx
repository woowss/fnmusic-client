import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useAuthStore } from '../stores/authStore'

export function LoginView() {
  const { status, loading, booting, error, bootError, boot, login, clearError } = useAuthStore()
  const [origin, setOrigin] = useState('')
  const [accessCode, setAccessCode] = useState('')
  const [username, setUsername] = useState(status.savedUsername ?? '')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [remember, setRemember] = useState(status.rememberPassword)

  // status 是挂载后才异步取回的（App 的 boot → status），首帧拿到的还是 INITIAL，
  // 所以 useState 的初值接不到 savedUsername / savedOrigin / rememberPassword。
  // 等它回来预填一次，且只填用户尚未改动的字段。
  //
  // 预填的只有**非秘密**的三样：服务器地址、用户名、勾选状态。
  // 口令与访问码永远不会到这里来——自动登录由主进程直接做（见 authStore.boot）。
  const prefilled = useRef(false)
  const savedUsername = status.savedUsername
  const savedOrigin = status.savedOrigin
  const savedRemember = status.rememberPassword

  useEffect(() => {
    if (prefilled.current) return
    if (savedUsername === null && savedOrigin === null && !savedRemember) return
    prefilled.current = true
    if (savedOrigin !== null) setOrigin((cur) => (cur === '' ? savedOrigin : cur))
    if (savedUsername !== null) setUsername((cur) => (cur === '' ? savedUsername : cur))
    if (savedRemember) setRemember(true)
  }, [savedUsername, savedOrigin, savedRemember])

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    await login({ origin: origin.trim(), accessCode, username, password, rememberPassword: remember })
  }

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={onSubmit}>
        {/* 官方登录页的品牌块：红色圆角 logo + 产品名 + 一句说明。
            左边那团彩色环境光由 .login-page::before 提供（见 styles.css）。 */}
        <div className="login-brand">
          <div className="login-logo" aria-hidden="true">
            <svg viewBox="0 0 16 16">
              <path d="M6.2 12.3a2 2 0 1 1-1.3-1.9V4.1l6-1.4v2.1l-4.7 1.1z" fill="currentColor" />
            </svg>
          </div>
          <div>
            <h1>fnMusic</h1>
            <p className="login-sub">连接你自建的飞牛音乐</p>
          </div>
        </div>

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
          <div className="login-password-wrap">
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => { setPassword(e.target.value); clearError() }}
              autoComplete="current-password"
            />
            <button
              type="button"
              className="login-password-toggle"
              onClick={() => setShowPassword((v) => !v)}
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
            >
              {showPassword ? '隐藏' : '显示'}
            </button>
          </div>
        </label>

        <label className="login-checkbox">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          记住登录（下次打开自动登录，凭据用系统密钥加密存储）
        </label>

        {bootError && (
          <div className="login-error login-boot-error" role="alert">
            <span>{bootError}</span>
            <button
              type="button"
              className="login-error-retry"
              onClick={() => void boot()}
              disabled={loading || booting}
            >
              重试
            </button>
          </div>
        )}
        {error && <div className="login-error" role="alert">{error}</div>}
        {status.credentialWarning && (
          <div className="login-error credential-warning" role="alert">
            {status.credentialWarning}
          </div>
        )}

        <button type="submit" disabled={loading || booting}>
          {loading ? '连接中…' : '登录'}
        </button>
      </form>
    </div>
  )
}
