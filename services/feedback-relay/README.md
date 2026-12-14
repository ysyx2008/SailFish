# SailFish 反馈中转服务（阿里云 FC 香港地域）

轻量级无状态中转服务（纯 Node.js 20+，零第三方依赖），接收旗鱼桌面端发来的反馈（描述 + 标注截图 + 脱敏日志摘要），经限流与校验后代为写入私有 GitHub 仓库 `ysyx2008/SailFish-Feedback`。

## 为什么选中国香港地域

- 国内三网直连延迟低、稳定；
- 机房直连 `api.github.com` 畅通无阻；
- 按量付费，低频反馈几乎 0 成本；
- 截图直接提交到私有仓库的独立 `assets` 分支，无需额外配置 OSS 图床，且图片访问权限完全跟随私有仓库。

## 1. 创建最小权限 GitHub Token

在 GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** 新建一把 Token：

- **Repository access**：Only select repositories → `ysyx2008/SailFish-Feedback`
- **Repository permissions**：
  - `Issues`：Read and write
  - `Contents`：Read and write（用于上传截图到 `assets` 分支）
  - 其余权限全部保持 No access

## 2. 部署到阿里云函数计算 FC 3.0

1. 打开阿里云函数计算控制台，地域切换为 **中国香港（cn-hongkong）**。
2. 创建函数 → **事件函数**（或 Web 函数）：
   - 运行时：`Node.js 20`
   - 代码上传：将本目录（`handler.mjs`、`fc-index.mjs`）打包为 zip 上传
   - 请求处理程序：`fc-index.handler`
   - 内存：`256 MB`，超时：`30 秒`
3. 配置环境变量：
   - `GITHUB_TOKEN`：第 1 步生成的细粒度 PAT
   - `GITHUB_OWNER`：`ysyx2008`（默认值，可不填）
   - `GITHUB_REPO`：`SailFish-Feedback`（默认值，可不填）
   - `GITHUB_ASSETS_BRANCH`：`assets`（默认值，可不填）
   - `RATE_LIMIT_MAX`：`5`（单 IP 每小时上限，可按需调整）
4. 创建 **HTTP 触发器**（无需认证，允许 `POST` / `GET` / `OPTIONS`），触发器自带阿里云官方托管 HTTPS 域名（`*.cn-hongkong.fcapp.run`），客户端默认直连即可，无需维护证书续期。
5. （可选）如需使用自定义域名 `feedback.sfterm.com`，在阿里云 DNS 添加 CNAME 记录指向 FC 公网域名并在 FC 绑定 HTTPS 证书。

## 3. 验证

```bash
curl https://sailfisck-relay-byxswvucku.cn-hongkong.fcapp.run/health
# 期望返回：{"ok":true,"service":"sailfish-feedback-relay"}
```

## 4. 本地联调

```bash
GITHUB_TOKEN=<你的Token> node services/feedback-relay/local-server.mjs
# 另开终端：
SAILFISH_FEEDBACK_ENDPOINT=http://127.0.0.1:8787/api/feedback npm run dev
```
