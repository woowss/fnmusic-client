import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve(__dirname, 'src/shared') } },
  test: {
    environment: 'node',
    // tests/ 放主进程与协议层的用例；渲染进程的 store 用例与源码同目录
    // （tsconfig.node.json 是 composite 工程，不允许引用 src/renderer 下的文件）。
    include: ['tests/**/*.test.ts', 'src/renderer/**/*.test.ts', 'src/shared/**/*.test.ts'],
  },
})
