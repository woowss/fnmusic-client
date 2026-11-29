import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

// 三个构建目标都要注册 @shared 别名。
// 只在 renderer 注册是不够的：preload 会 `import { IPC } from '@shared/ipc'`，
// 那是值导入（不是 import type，不会被擦除），缺别名会解析失败。
const sharedAlias = { '@shared': resolve(__dirname, 'src/shared') }

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/main/index.ts') } } },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: sharedAlias },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        // 强制输出 CommonJS。
        // sandbox: true 的渲染进程不支持 ESM preload，而 package.json 的
        // "type": "module" 会让 electron-vite 默认产出 .mjs——两者不能共存。
        // 我们的 preload 只用 contextBridge / ipcRenderer，不需要 ESM。
        output: { format: 'cjs', entryFileNames: 'index.cjs' },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: { alias: sharedAlias },
    plugins: [react()],
  },
})
