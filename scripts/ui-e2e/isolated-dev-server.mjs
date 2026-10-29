/** 只启动隔离端口上的前端开发服务器；禁用 Electron 自动启动，由 launchApp 管理临时数据和窗口。 */
import { createServer, loadConfigFromFile } from 'vite'
import { REPO } from './launch.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export async function startIsolatedDevServer() {
  const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, undefined, REPO)
  if (!loaded) throw new Error('无法读取开发配置')
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sft-vite-e2e-'))
  const server = await createServer({
    ...loaded.config,
    cacheDir,
    root: REPO,
    configFile: false,
    plugins: loaded.config.plugins.flat(Infinity).filter(plugin => plugin && plugin.name !== 'vite-plugin-electron'),
    server: { ...loaded.config.server, host: '127.0.0.1', port: 0, strictPort: false, hmr: false, open: false },
  })
  await server.listen()
  const address = server.httpServer.address()
  if (!address || typeof address === 'string') { await server.close(); throw new Error('隔离开发端口不可用') }
  return { url: `http://127.0.0.1:${address.port}/`, close: async () => { await server.close(); fs.rmSync(cacheDir, { recursive: true, force: true }) } }
}
