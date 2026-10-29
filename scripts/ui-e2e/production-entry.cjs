/** 本地生产包的测试外壳：保留 isPackaged 和正式业务入口，强制临时数据与安静窗口。 */
require('./isolate-data.cjs')
if (process.env.SFT_UI_TEST_VISIBLE !== '1') require('./no-focus.cjs')
require('./render-comparison.cjs')
require('../../dist-electron/main.js')
