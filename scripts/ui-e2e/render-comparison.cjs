/** 仅供隔离窗口对比：不改变产品的默认开发模式设置。 */
const { app } = require('electron')
app.on('web-contents-created', (_event, contents) => {
  // 固定对比视口，不让开发工具占走主窗口宽度；不影响被测前端的开发编译模式。
  if (process.env.SFT_E2E_DEV_SERVER_URL) contents.openDevTools = () => {}
})
if (process.env.SFT_E2E_DEV_SERVER_URL) {
  const url = new URL(process.env.SFT_E2E_DEV_SERVER_URL)
  if (url.hostname !== '127.0.0.1') throw new Error('隔离开发服务器必须使用本机回环地址')
  process.env.VITE_DEV_SERVER_URL = url.href
}
if (process.env.SFT_E2E_USE_GPU === '0') app.disableHardwareAcceleration()
if (process.env.SFT_E2E_USE_GPU === '1') app.disableHardwareAcceleration = () => {}
