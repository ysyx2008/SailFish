# 应用内自动更新与阿里云 OSS 布局

本文描述 SailFish 桌面端的**应用内更新**（`electron-updater`）与**阿里云 OSS** 发布物布局。发版流程见 `.claude/skills/release/SKILL.md`；CI 上传见 `.github/workflows/build-release.yml` → `upload-oss`。

## 更新源

| 源 | 用途 | 元数据 |
|----|------|--------|
| GitHub Releases | 国际用户、差分 blockmap 历史齐全 | `latest.yml` / `latest-mac.yml` / `latest-linux.yml` |
| 阿里云 OSS `releases/` | 国内加速（`electron/main.ts` 测速选源） | 同上，路径见下文 |

Steam 构建（`VITE_STEAM_BUILD`）跳过应用内更新。

## OSS 桶：两套路径

桶名：`oss://sfterm-download`  
公网：`https://sfterm-download.oss-cn-wuhan-lr.aliyuncs.com/`

**勿混用**：官网下载与自动更新使用不同目录与命名规则。

### 桶根目录 — 官网手动下载（无版本号）

每次发版 `ossutil cp -f` **覆盖**，始终只有最新一份。

| 对象 | 平台 |
|------|------|
| `SailFish-Setup.exe` | Windows NSIS |
| `SailFish-x64.zip` | Windows 便携包（GitHub Release 上的 `SailFish-<版本>-win.zip`） |
| `SailFish-arm64.dmg` / `SailFish-x64.dmg` | macOS |
| `SailFish.AppImage` / `SailFish.deb` | Linux |

用户从官网点「下载」走这里；**不参与**差分更新逻辑。

### `releases/` — 应用内自动更新（带版本号）

`electron-updater` 读取 `releases/latest.yml`（mac/linux 为 `latest-mac.yml` / `latest-linux.yml`）。  
`latest.yml` 中的 `path` 为**带版本号**的安装包，例如 `SailFish-Setup-10.43.2.exe`。

| 对象 | 保留策略 |
|------|----------|
| `latest*.yml`、`release-meta.json` | 每次覆盖为最新 |
| 完整安装包（`.exe` / `.dmg` / `.zip` / `.AppImage`） | **`releases/` 内只保留当前最新版**（约 620MB/个，省存储） |
| `*.blockmap` | **永久保留**（约 600KB/个；**勿**对 blockmap 配置 OSS 生命周期删除） |

Windows 便携包在这里保留现有 OSS 命名 `SailFish-<版本>-x64.zip`；应用内更新仍使用 `.exe`。

发版 CI 在上传完成后执行 `scripts/clean-oss-old-installers.sh`：删除 `releases/` 下旧版完整包，**不删 blockmap**，**不碰桶根目录**固定名文件。

### `optional/speech/` — 按需语音识别模型包

与应用安装包分离，不随 `download:models` / electron-builder 打进客户端。

| 对象 | 说明 |
|------|------|
| `speech-pack-{ver}.zip` | ASR + 标点 + `manifest.json`（见 `electron/services/speech/SPEC.md`） |
| （可选）`speech-pack-latest.json` | 指向推荐版本 |

GitHub 对应独立 Release tag：`speech-pack-v{ver}`（不要挂在每次应用 `vX.Y.Z` 上）。

构建：`npm run build:speech-pack` → `release/speech-pack-1.0.0.zip`。

### `optional/cua-driver/{ver}/` — 按需操作电脑驱动

与应用安装包分离，按版本号分目录存放上游锁定版本（如 `0.73.7`）的精简二进制包（`cua-driver-rs-{ver}-<platform>-binary.{tar.gz,zip}`），供国内用户加速下载。

- 客户端下载时**优先尝试 OSS**，若未上传、返回 403/404 或连接超时，自动静默回退到 GitHub 官方 Release，且最终统一经过硬编码 SHA-256 校验。
- UI「离线下载地址」只展示 GitHub 官方链接，不对外暴露 OSS 地址；客户端请求 OSS 时携带官网 `Referer`，便于后续按需开启 OSS Referer 防盗链。
- 需要止损或停用镜像时，直接删除 `optional/cua-driver/` 或改为私有即可，老客户端零报错回退 GitHub。

## 差分更新如何工作（Windows）

1. 客户端 `electron-updater` 读取 `latest.yml`，发现新版本。
2. 下载**新版**与**旧版** `.blockmap`（旧版 URL 由文件名中的版本号替换得到，例如 `10.43.1` → `10.43.2`）。
3. 从本机 `%LOCALAPPDATA%/{updaterCacheDirName}/installer.exe` 复制未变块（NSIS 安装/更新时写入）。
4. 通过 HTTP **单段** Range 从 OSS/GitHub 上的**新版完整包**只拉取变更块，组装新安装包。

若旧 blockmap 404、本机无 `installer.exe`、或 Range 失败 → 静默回退**全量下载**（进度总量 ≈ 完整 exe 大小）。

**国内 OSS 曾长期全量的常见原因**：

1. `releases/` 只留了最新安装包、没有历史 blockmap → 现策略为 blockmap 永久累积。
2. `electron-updater` 对 generic 源默认开 multipart Range，而**阿里云 OSS 不支持**（多段 Range 只回第一段）→ 差分校验失败后回退全量。客户端 OSS feed 已设 `useMultipleRangeRequest: false`（与 GitHub provider 行为一致）。

## 安装阶段

点「立即安装」只跑 NSIS 静默安装，**不再**在退出前同步备份 userData（NSIS 不覆盖 AppData；有 schema 变更时由启动 migration 的 `pre-migration` 备份兜底）。「退出时安装」路径本来也不做安装前备份。

## 平台差异

| 平台 | 应用内下载 | 差分 | 说明 |
|------|-----------|------|------|
| Windows | ✅ | ✅（条件满足时） | NSIS + blockmap |
| Linux | ✅ | 类似机制 | AppImage + blockmap |
| macOS | ❌ | — | 无 zip 目标、无公证；UI 引导官网下 DMG |

mac 相关代码：`src/composables/useAppUpdaterPrompts.ts`、`SettingsModal.vue`（`isMac` 分支）。

## 相关文件

| 文件 | 职责 |
|------|------|
| `electron/main.ts` | `autoUpdater`、GitHub/OSS 双源、IPC |
| `.github/workflows/build-release.yml` | 构建 + 上传 OSS + 调用清理脚本 |
| `scripts/clean-oss-old-installers.sh` | 清理 `releases/` 旧版完整包 |
| `scripts/generate-release-meta.js` | 更新弹窗版本摘要 |

## 维护注意

- 修改 OSS 布局或清理规则时，**同步更新本文**。
- 不要在 OSS 控制台对 `releases/*.blockmap` 设自动过期。
- 桶根目录固定名文件与 `releases/` 版本化文件职责不同，改 CI 时对照本文两节表格。
