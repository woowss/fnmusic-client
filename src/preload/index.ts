import { contextBridge } from 'electron'

// Task 7 会替换为完整桥接
contextBridge.exposeInMainWorld('fnmusic', {})
