# 手机 DeepSeek · iPhone 独立版

一个只属于你自己的 DeepSeek 手机网页 App：不用安装第三方 App，不用写苹果快捷指令，**也不需要家里的电脑开着**。用手机流量、在任何 Wi‑Fi 下都能聊。

**直接打开：** <https://lubenwei1599-maker.github.io/phone-deepseek/>

> 这个仓库里只有静态页面代码，**没有 API Key，没有聊天记录，也没有用户上传的图片**。API Key 是你之后在手机上首次设置时填写的，用口令加密后只保存在那台手机的浏览器里；聊天和图片请求由手机直接发往 `api.deepseek.com`。

## 在 iPhone 上安装（做一次）

1. 用 iPhone 的 **Safari** 打开 <https://lubenwei1599-maker.github.io/phone-deepseek/>。
2. 粘贴你自己的 DeepSeek API Key（在 [开放平台](https://platform.deepseek.com/api_keys) 创建），设置一个访问口令（至少 4 位，建议 6 位以上）。
3. 点「保存并开始使用」。
4. 点 Safari 底部的「分享」→「添加到主屏幕」→「添加」。
5. 以后点桌面的星形图标进入，输入口令解锁即可。

> 如果当前网络打不开 `github.io`，请先打开 VPN，或告诉我改用 Cloudflare Pages。

## 它和电脑版的区别

| | 电脑局域网版 | iPhone 独立版（本仓库） |
|---|---|---|
| 需要电脑开着吗 | 需要 | **不需要** |
| 需要和电脑同一个 Wi‑Fi 吗 | 需要 | **不需要**，手机能上网就行 |
| API Key 存在哪 | 电脑的 `data/config.json` | **这台手机浏览器里**（口令加密：PBKDF2‑SHA256 + AES‑256‑GCM） |
| 请求路径 | 手机 → 电脑 → DeepSeek | 手机浏览器 → DeepSeek（官方 CORS） |
| 聊天记录 | 该电脑浏览器 localStorage | 这台手机浏览器 localStorage |
| 图片 | 无 | 相册/拍照选图，压缩后存 IndexedDB，仅支持 Flash |
| 每条回答的 token 用量、估算费用、官方余额 | 有 | 有 |

## 安全说明

- 访问口令不是摆设：API Key 用 PBKDF2‑SHA256（21 万次）派生密钥、AES‑256‑GCM 加密后才写入 `localStorage`；页面脚本里、网页源代码里都没有明文 Key。
- 解锁后的 Key 只在内存里用于请求 `https://api.deepseek.com`；页面刷新或锁定后需要重新输入口令。
- 页面有 CSP，只允许脚本从本站加载，网络请求只允许发往 `api.deepseek.com`。
- **忘记口令无法找回**，只能到解锁页展开「忘记口令了？」清除本机数据并重新填写 Key（聊天记录也会一起清掉）。
- 图片在上传前被压缩为最长边 ≤1600px 的 JPEG，存在浏览器 **IndexedDB**；只有发消息时才会传给 `api.deepseek.com`。图片请求受同一 CSP 限制，不会发往别处。清除 Safari 网站数据 / 重置应用会删除图片。
- 不要把 API Key 发给任何人；如果怀疑泄露，立刻到开放平台删除/重建 Key。
- 添加到主屏幕后，即使托管页面只是静态站点，也要保持能访问 `github.io` 或使用已缓存的界面；首次安装和每次升级页面需要联网。

## 功能

- DeepSeek Flash / V4 Pro；深度思考（low / high / max）开关
- **发图片、截图**（每条最多 4 张）：点输入框左边的图片按钮从 iPhone 相册选图或拍照，可预览/删除/点开看大图。仅 **DeepSeek Flash** 支持看图；选 Pro 时添加图片会自动切到 Flash。图片在手机本机压成最长边 1600px 的 JPEG，再以 `image_url` data URL 发送。支持 JPEG / PNG / WebP / GIF（Safari 能解码的 HEIC 会自动转 JPEG，个别不支持的换截图即可）。
- 流式输出、Markdown、表格、代码块复制、重新生成、停止生成
- 每条回复下方显示 DeepSeek 返回的真实 token `usage`：输入、输出、缓存命中、估算费用
- 侧边栏查询 DeepSeek 官方 `/user/balance` 余额，每条回答后自动刷新
- 系统提示词、对话自动保存、导出 JSON、清空对话
- 图片存在 IndexedDB，文字记录在 localStorage；导出的 JSON 只有文字和图片元数据，不含图片文件
- PWA：Service Worker 缓存页面外壳，可「添加到主屏幕」全屏使用

费用：没有中间商，API 费用直接从你的 DeepSeek 开放平台余额扣（先赠金后充值）。页面里的费用是按官方 2026‑12‑18 公示价按时段**估算**，实际以 [官方用量页](https://platform.deepseek.com/usage) 为准。平时用 Flash 即可，开深度思考或 Pro 会更贵。

## 部署说明

这个文件夹是纯静态站点（无后端、无构建步骤、无 npm 依赖），通过 GitHub Pages 托管：

- 仓库：<https://github.com/lubenwei1599-maker/phone-deepseek>
- 在线地址：<https://lubenwei1599-maker.github.io/phone-deepseek/>
- 所有页面路径均为相对路径，因此放在 `/phone-deepseek/` 子路径下也能正常使用 Service Worker 和 PWA。
- 安全头在 `index.html` 的 CSP `<meta>` 里（GitHub Pages 不支持 `_headers` 文件；Cloudflare Pages 部署时 `_headers` 也会生效）。
- `.nojekyll` 用于让 GitHub Pages 原样提供静态文件。

本地测试（不连真实 DeepSeek、不花钱）：需要用 `..\手机DeepSeek\runtime\node.exe` 运行 `tests\browser-test.mjs`（原有界面/加密流程 14 项）与 `tests\image-test.mjs`（图片上传 13 项，覆盖压缩、image_url 请求、Flash/Pro 切换、IndexedDB 持久化、大图查看、删除清理以及 4 张上限）。它会在本地起一个只用 `/phone-deepseek/` 子路径的静态服务器，并用无头 Chrome + 注入的假 DeepSeek 跑完整流程。

## 文件结构

```text
手机DeepSeek-独立版/
├─ index.html                 界面
├─ style.css
├─ app.js                     界面逻辑（与电脑版基本共用）
├─ local-api.js               浏览器内的“零服务器后端”：加密保存 Key、直连 DeepSeek、模拟 /api/*
├─ manifest.webmanifest       PWA 清单
├─ sw.js                      Service Worker
├─ icon.svg / icons/          App 图标
├─ vendor/                    marked、DOMPurify（本地）
├─ _headers                   仅 Cloudflare Pages 使用的安全响应头
├─ .nojekyll                  GitHub Pages 不跑 Jekyll
├─ robots.txt                 不让搜索引擎收录
├─ tests/browser-test.mjs     无头 Chrome 界面测试 + 截图
└─ tests/image-test.mjs       图片上传测试 + 截图
```

另有一份给手机用户看的完整说明：[使用说明.md](使用说明.md)。

—— 手机 DeepSeek · iPhone 独立版 v1.1.0 · 2026‑12‑18
